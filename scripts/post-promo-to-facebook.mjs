#!/usr/bin/env node
// Posts the least-recently-shown active promo to the business Facebook Page,
// rotating language each run (en -> zh -> es -> en). Uploads the image as
// multipart binary when present in public/promos/, otherwise falls back to
// a link-only post via /feed. State in scripts/fb-promo-log.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { fetchPlanPrices, validatePost } from './lib/validate-post.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const promosRoot = path.join(repoRoot, 'promos');
const imagesRoot = path.join(repoRoot, 'public', 'promos');
const logPath = path.join(__dirname, 'fb-promo-log.json');

// Promos are English-only: the owner asked for English copy after the
// three-language rotation produced zh/es posts for a US-targeted campaign.
// promos/zh and promos/es stay on disk as history but are never posted.
const LOCALES = ['en'];
const NEXT_LOCALE = { en: 'en' };
const EPOCH = '1970-01-01T00:00:00.000Z';
const FB_GRAPH_VERSION = 'v21.0';

function readLog() {
  if (!fs.existsSync(logPath)) {
    return { next_locale: 'en', history: { en: {} } };
  }
  const raw = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  if (!LOCALES.includes(raw.next_locale)) raw.next_locale = 'en';
  raw.history ??= {};
  for (const locale of LOCALES) raw.history[locale] ??= {};
  return raw;
}

function writeLog(log) {
  fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + '\n');
}

function listPromos(locale) {
  const dir = path.join(promosRoot, locale);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.md'))
    .map((name) => {
      const fullPath = path.join(dir, name);
      const { data, content } = matter(fs.readFileSync(fullPath, 'utf8'));
      return {
        id: String(data.id || name.replace(/\.md$/, '')),
        type: String(data.type || 'plan'),
        image: data.image ? String(data.image) : null,
        cta_url: data.cta_url ? String(data.cta_url) : null,
        start_date: data.start_date ? String(data.start_date) : null,
        end_date: data.end_date ? String(data.end_date) : null,
        priority: Number(data.priority ?? 0),
        body: content.trim(),
      };
    });
}

function isActive(promo, now) {
  if (promo.start_date && new Date(promo.start_date) > now) return false;
  if (promo.end_date) {
    const end = new Date(promo.end_date);
    end.setUTCHours(23, 59, 59, 999);
    if (end < now) return false;
  }
  return true;
}

function pickNext(promos, historyForLocale) {
  if (promos.length === 0) return null;
  return promos
    .map((p) => ({
      promo: p,
      lastPosted: historyForLocale[p.id] || EPOCH,
    }))
    .sort((a, b) => {
      if (a.lastPosted !== b.lastPosted) return a.lastPosted < b.lastPosted ? -1 : 1;
      if (a.promo.priority !== b.promo.priority) return b.promo.priority - a.promo.priority;
      return a.promo.id < b.promo.id ? -1 : 1;
    })[0].promo;
}

function buildCaption(promo) {
  const parts = [promo.body];
  if (promo.cta_url) {
    parts.push('');
    parts.push(promo.cta_url);
  }
  return parts.join('\n');
}

/**
 * Post the poster itself, the way generate-poster.mjs does successfully every
 * day against this same Page.
 *
 * The earlier attempt here uploaded the file as multipart `source` and was
 * abandoned as needing App Review. Passing a public `url` instead works with
 * the META_ACCESS_TOKEN pair, which is why the daily generated poster has
 * been appearing on the Page while promo posters have not. Two steps:
 * exchange the token for the Page's own token, then hand Facebook a URL.
 */
async function resolvePageToken(token, pageId) {
  try {
    const res = await fetch(
      `https://graph.facebook.com/${FB_GRAPH_VERSION}/${pageId}?fields=access_token&access_token=${encodeURIComponent(token)}`
    );
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.error && data.access_token) return data.access_token;
  } catch {
    /* fall through to the token we were given */
  }
  return token;
}

async function uploadToImgbb(buffer) {
  const key = process.env.IMGBB_API_KEY;
  if (!key) throw new Error('IMGBB_API_KEY is not set.');
  const body = new URLSearchParams({ image: buffer.toString('base64') });
  const res = await fetch(`https://api.imgbb.com/1/upload?key=${key}`, { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  const url = data?.data?.url || data?.data?.display_url;
  if (!res.ok || !url) throw new Error(`imgbb upload failed: ${JSON.stringify(data).slice(0, 200)}`);
  return url;
}

async function postPhotoByUrl(pageId, token, imageUrl, caption) {
  const res = await fetch(
    `https://graph.facebook.com/${FB_GRAPH_VERSION}/${pageId}/photos`,
    { method: 'POST', body: new URLSearchParams({ url: imageUrl, caption, access_token: token }) }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    throw new Error(
      `FB /photos failed (${res.status}): ${body.error?.message || JSON.stringify(body)}`
    );
  }
  return body.post_id || body.id;
}

async function postFeed(pageId, token, message, link) {
  const payload = { message, access_token: token };
  if (link) payload.link = link;
  const res = await fetch(
    `https://graph.facebook.com/${FB_GRAPH_VERSION}/${pageId}/feed`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    throw new Error(
      `FB /feed failed (${res.status}): ${body.error?.message || JSON.stringify(body)}`
    );
  }
  return body;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');

  // Two credential pairs reach the same Page. FB_PAGE_* posts text to /feed.
  // META_* is the pair generate-poster.mjs uses to post actual photos, so it
  // is preferred whenever a poster and an imgbb key are both available.
  const pageId = process.env.FB_PAGE_ID;
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  const metaPageId = process.env.META_PAGE_ID;
  const metaToken = process.env.META_ACCESS_TOKEN;
  const canPostPhoto = Boolean(metaPageId && metaToken && process.env.IMGBB_API_KEY);
  if (!dryRun && !canPostPhoto && (!pageId || !token)) {
    console.error('Set META_ACCESS_TOKEN + META_PAGE_ID + IMGBB_API_KEY (photo posts), or FB_PAGE_ID + FB_PAGE_ACCESS_TOKEN (text posts).');
    process.exit(1);
  }

  const now = new Date();
  const log = readLog();
  const locale = log.next_locale;
  console.log(`[fb-promo] selected locale: ${locale}`);

  const all = listPromos(locale);
  if (all.length === 0) {
    console.warn(`[fb-promo] no promo files in promos/${locale} — advancing locale.`);
    log.next_locale = NEXT_LOCALE[locale];
    writeLog(log);
    return;
  }

  const active = all.filter((p) => isActive(p, now));
  if (active.length === 0) {
    console.warn(`[fb-promo] no active promos in ${locale} — advancing locale.`);
    log.next_locale = NEXT_LOCALE[locale];
    writeLog(log);
    return;
  }

  if (active.length === 1) {
    console.warn(`[fb-promo] only 1 active promo in ${locale} — same one will repeat next ${locale} run.`);
  }

  const promo = pickNext(active, log.history[locale]);
  const caption = buildCaption(promo);

  // Promos bypassed the price gate that guards blog posts, which is how
  // "$15/month — 5 GB high-speed data" posted daily for a plan with 1 GB.
  // Same catalog, same check, before anything leaves.
  try {
    const prices = await fetchPlanPrices();
    const check = validatePost({ title: promo.id, body: caption }, prices, { checkDataClaims: true });
    if (!check.ok) {
      console.error(`[promo] REFUSING to post "${promo.id}" — failed validation:`);
      for (const problem of check.problems) console.error(`   - ${problem}`);
      process.exitCode = 1;
      return;
    }
  } catch (err) {
    console.error(`[promo] cannot verify prices (${err.message}) — not posting.`);
    process.exitCode = 1;
    return;
  }

  const imagePath = promo.image ? path.join(imagesRoot, promo.image) : null;
  const hasPoster = Boolean(imagePath && fs.existsSync(imagePath));
  if (promo.image && !hasPoster) {
    console.warn(`[fb-promo] "${promo.id}" names image ${promo.image}, which is not in public/promos — posting text only.`);
  }
  const asPhoto = hasPoster && canPostPhoto;

  if (dryRun) {
    console.log(`[fb-promo] would post "${promo.id}" as ${asPhoto ? 'a photo (/photos)' : 'text + link (/feed)'}`);
    if (hasPoster && !canPostPhoto) {
      console.log('[fb-promo] poster present but META_ACCESS_TOKEN / META_PAGE_ID / IMGBB_API_KEY not all set, so it would go out text-only.');
    }
    if (asPhoto) {
      const pageToken = await resolvePageToken(metaToken, metaPageId);
      const res = await fetch(
        `https://graph.facebook.com/${FB_GRAPH_VERSION}/${metaPageId}?fields=name&access_token=${encodeURIComponent(pageToken)}`
      );
      const data = await res.json().catch(() => ({}));
      console.log(data.name ? `[fb-promo] page reachable: ${data.name}` : `[fb-promo] page check failed: ${data.error?.message || 'unknown'}`);
    }
    console.log('--- caption that would post ---');
    console.log(caption);
    console.log('-------------------------------');
    console.log('--dry-run: validated and posted nothing.');
    return;
  }

  try {
    if (asPhoto) {
      // Deliberately no fall back to /feed if this throws. A /photos call that
      // fails after Facebook has created the post would otherwise publish the
      // promo twice; the next daily run retries instead.
      const pageToken = await resolvePageToken(metaToken, metaPageId);
      const imageUrl = await uploadToImgbb(fs.readFileSync(imagePath));
      console.log(`[fb-promo] poster uploaded: ${imageUrl}`);
      const id = await postPhotoByUrl(metaPageId, pageToken, imageUrl, caption);
      console.log(`[fb-promo] posted "${promo.id}" as a photo (${id})`);
    } else {
      console.log(`[fb-promo] posting "${promo.id}" via /feed`);
      await postFeed(pageId, token, caption, promo.cta_url);
    }
    log.history[locale][promo.id] = now.toISOString();
    log.next_locale = NEXT_LOCALE[locale];
    writeLog(log);
    console.log(`[fb-promo] done. Next run will post ${log.next_locale}.`);
  } catch (err) {
    console.error(`[fb-promo] send failed: ${err.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Posts the least-recently-shown active promo POSTER to Instagram.
 *
 * Why this exists: nothing connected promos/ to Instagram. The only script
 * that posted there was generate-poster.mjs, which invents a fresh poster with
 * the model every day, so an owner-supplied poster (the Mexico campaign) could
 * reach Facebook and Telegram but never Instagram.
 *
 * Instagram differs from the other three promo targets in two ways that shape
 * this script:
 *
 *   1. A post REQUIRES an image. Promos without an `image:` field are skipped
 *      rather than posted as text, so a caption never goes out poster-less.
 *   2. The image must be reachable at a public URL — Instagram fetches it
 *      itself and will not take an upload. public/promos/ is not served
 *      anywhere public, so the file goes to imgbb first, the same host
 *      generate-poster.mjs has been using successfully.
 *
 * Credentials are META_ACCESS_TOKEN / META_IG_USER_ID — the pair that posts to
 * Instagram today — NOT the FB_PAGE_* pair the other promo scripts use.
 *
 * Captions are English only, like the other promo posters. State in
 * scripts/ig-promo-log.json.
 *
 *   node scripts/post-promo-to-instagram.mjs [--dry-run]
 */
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
const logPath = path.join(__dirname, 'ig-promo-log.json');

const dryRun = process.argv.includes('--dry-run');
const LOCALE = 'en';
const EPOCH = '1970-01-01T00:00:00.000Z';
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';

// Instagram's own limits. Exceeding either is a 400, so clamp instead.
const CAPTION_MAX = 2200;
const HASHTAG_MAX = 30;

function readLog() {
  if (!fs.existsSync(logPath)) return { history: { en: {} } };
  const raw = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  raw.history ??= {};
  raw.history[LOCALE] ??= {};
  return raw;
}

function writeLog(log) {
  fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + '\n');
}

function listPromos() {
  const dir = path.join(promosRoot, LOCALE);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.md'))
    .map((name) => {
      const { data, content } = matter(fs.readFileSync(path.join(dir, name), 'utf8'));
      return {
        id: String(data.id || name.replace(/\.md$/, '')),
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

function pickNext(promos, history) {
  if (promos.length === 0) return null;
  return promos
    .map((p) => ({ promo: p, lastPosted: history[p.id] || EPOCH }))
    .sort((a, b) => {
      if (a.lastPosted !== b.lastPosted) return a.lastPosted < b.lastPosted ? -1 : 1;
      if (a.promo.priority !== b.promo.priority) return b.promo.priority - a.promo.priority;
      return a.promo.id < b.promo.id ? -1 : 1;
    })[0].promo;
}

function buildCaption(promo) {
  // A URL in an Instagram caption is not clickable, but it still tells people
  // where to go, and it is the same destination the other platforms link to.
  const parts = [promo.body];
  if (promo.cta_url) parts.push('', promo.cta_url);
  let caption = parts.join('\n');

  const tags = caption.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  if (tags.length > HASHTAG_MAX) {
    // Drop the overflow from the end rather than let Instagram reject the post.
    for (const tag of tags.slice(HASHTAG_MAX)) caption = caption.replace(' ' + tag, '');
    console.warn(`[ig-promo] trimmed ${tags.length - HASHTAG_MAX} hashtag(s) over Instagram's limit of ${HASHTAG_MAX}.`);
  }
  if (caption.length > CAPTION_MAX) {
    caption = caption.slice(0, CAPTION_MAX - 1).trimEnd() + '…';
    console.warn(`[ig-promo] caption truncated to Instagram's ${CAPTION_MAX}-character limit.`);
  }
  return caption;
}

async function graph(pathPart, params) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${pathPart}`, {
    method: 'POST',
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(`Graph API ${res.status}: ${data.error?.message || JSON.stringify(data)}`);
  }
  return data;
}

async function uploadToImgbb(buffer) {
  const key = process.env.IMGBB_API_KEY;
  if (!key) throw new Error('IMGBB_API_KEY is not set — Instagram needs a public image URL.');
  const body = new URLSearchParams({ image: buffer.toString('base64') });
  const res = await fetch(`https://api.imgbb.com/1/upload?key=${key}`, { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  const url = data?.data?.url || data?.data?.display_url;
  if (!res.ok || !url) throw new Error(`imgbb upload failed: ${JSON.stringify(data).slice(0, 200)}`);
  return url;
}

async function igWaitReady(token, creationId) {
  // Instagram processes the fetched image asynchronously; publishing before it
  // finishes returns "Media ID is not available".
  for (let i = 0; i < 12; i++) {
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${creationId}?fields=status_code&access_token=${encodeURIComponent(token)}`,
    );
    const data = await res.json().catch(() => ({}));
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
      throw new Error(`Instagram container ${data.status_code}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('Instagram container never reached FINISHED.');
}

async function postToInstagram(token, igUserId, imageUrl, caption) {
  const container = await graph(`${igUserId}/media`, { image_url: imageUrl, caption, access_token: token });
  if (!container.id) throw new Error('Instagram: no creation id returned.');
  await igWaitReady(token, container.id);
  for (let attempt = 0; ; attempt++) {
    try {
      const published = await graph(`${igUserId}/media_publish`, {
        creation_id: container.id,
        access_token: token,
      });
      return published.id;
    } catch (err) {
      if (attempt < 3 && /not available|Media ID|not ready/i.test(err.message)) {
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      throw err;
    }
  }
}

async function main() {
  const token = process.env.META_ACCESS_TOKEN;
  const igUserId = process.env.META_IG_USER_ID;
  if (!dryRun && (!token || !igUserId)) {
    console.error('META_ACCESS_TOKEN and META_IG_USER_ID must be set.');
    process.exit(1);
  }

  const now = new Date();
  const log = readLog();
  const history = log.history[LOCALE];

  const all = listPromos();
  if (all.length === 0) {
    console.warn(`[ig-promo] no promo files in promos/${LOCALE} — nothing to post.`);
    return;
  }

  // Instagram cannot post without an image, and a promo whose `image:` names a
  // file that is not on disk would fail at upload. Both are filtered here so
  // the pick is always postable.
  const active = all.filter((p) => isActive(p, now));
  const withImage = active.filter((p) => p.image && fs.existsSync(path.join(imagesRoot, p.image)));
  const missing = active.filter((p) => p.image && !fs.existsSync(path.join(imagesRoot, p.image)));
  for (const p of missing) {
    console.warn(`[ig-promo] "${p.id}" names image ${p.image}, which is not in public/promos — skipping it.`);
  }
  const textOnly = active.filter((p) => !p.image);
  if (textOnly.length > 0) {
    console.log(`[ig-promo] ${textOnly.length} active promo(s) have no poster and cannot go to Instagram: ${textOnly.map((p) => p.id).join(', ')}`);
  }

  if (withImage.length === 0) {
    console.warn('[ig-promo] no active promo has a poster image — nothing to post.');
    return;
  }
  if (withImage.length === 1) {
    console.warn(`[ig-promo] only 1 active promo has a poster — "${withImage[0].id}" will repeat until another gets one.`);
  }

  const promo = pickNext(withImage, history);
  const caption = buildCaption(promo);
  const imagePath = path.join(imagesRoot, promo.image);

  // Same catalog check the other promo posters run. A wrong price on a poster
  // is worse than on text: the image outlives the caption.
  try {
    const prices = await fetchPlanPrices();
    const check = validatePost({ title: promo.id, body: caption }, prices, { checkDataClaims: true });
    if (!check.ok) {
      console.error(`[ig-promo] REFUSING to post "${promo.id}" — failed validation:`);
      for (const problem of check.problems) console.error(`   - ${problem}`);
      process.exitCode = 1;
      return;
    }
  } catch (err) {
    console.error(`[ig-promo] cannot verify prices (${err.message}) — not posting.`);
    process.exitCode = 1;
    return;
  }

  const sizeKb = Math.round(fs.statSync(imagePath).size / 1024);
  console.log(`[ig-promo] selected "${promo.id}" with poster ${promo.image} (${sizeKb} KB)`);

  if (dryRun) {
    console.log('--- caption that would post ---');
    console.log(caption);
    console.log('-------------------------------');
    if (token && igUserId) {
      const res = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${igUserId}?fields=username&access_token=${encodeURIComponent(token)}`,
      );
      const data = await res.json().catch(() => ({}));
      console.log(
        data.username ? `account reachable: @${data.username}` : `account check failed: ${data.error?.message || 'unknown'}`,
      );
    } else {
      console.log('account check skipped: META_ACCESS_TOKEN / META_IG_USER_ID not set.');
    }
    console.log('--dry-run: validated and posted nothing.');
    return;
  }

  try {
    const imageUrl = await uploadToImgbb(fs.readFileSync(imagePath));
    console.log(`[ig-promo] poster uploaded: ${imageUrl}`);
    const id = await postToInstagram(token, igUserId, imageUrl, caption);
    history[promo.id] = now.toISOString();
    writeLog(log);
    console.log(`[ig-promo] ✓ Instagram posted (${id})`);
  } catch (err) {
    console.error(`[ig-promo] post failed: ${err.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

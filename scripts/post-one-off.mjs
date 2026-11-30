#!/usr/bin/env node
/**
 * Publishes one owner-approved post (one-off/<name>/) ONCE: English on the
 * Facebook Page and Instagram, each language in its own Telegram channel.
 * Not part of any rotation. posted.json records each target, so a re-run only
 * does what is missing and never posts twice.
 *
 * The automation refuses dealer recruitment and NexiVolt mentions. The owner
 * approved this one post past those two rules on 2026-11-30; every other rule
 * still applies here, and nothing changes for the scheduled jobs.
 *
 *   node scripts/post-one-off.mjs master-agent [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import { fetchPlanPrices, validatePost } from "./lib/validate-post.mjs";

const name = process.argv[2];
const dry = process.argv.includes("--dry-run");
if (!/^[a-z0-9-]+$/.test(name ?? "")) throw new Error("usage: post-one-off.mjs <name> [--dry-run]");
const dir = path.join("one-off", name);
const posts = JSON.parse(fs.readFileSync(path.join(dir, "posts.json"), "utf8"));
const logPath = path.join(dir, "posted.json");
const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : {};
const record = (target, id) => {
  log[target] = { id: String(id), at: new Date().toISOString() };
  fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + "\n");
  console.log(`✓ ${target} posted (${id})`);
};

const ALLOWED = { "master-agent": [/^dealer-recruitment topic:/, /^unlaunched or separate product: "nexi ?volt"/i] };
const prices = await fetchPlanPrices();
for (const [locale, body] of Object.entries(posts)) {
  const { problems } = validatePost({ title: name, body }, prices, { checkDataClaims: true });
  const bad = problems.filter((p) => !(ALLOWED[name] ?? []).some((re) => re.test(p)));
  if (bad.length) throw new Error(`REFUSING ${locale}: ${bad.join("; ")}`);
  console.log(`${locale}: ok (${body.length} chars; allowed past: ${problems.length})`);
}

const { META_ACCESS_TOKEN, META_PAGE_ID, META_IG_USER_ID, TELEGRAM_BOT_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
const G = "https://graph.facebook.com/v21.0";
const raw = (file) => `https://raw.githubusercontent.com/${GITHUB_REPOSITORY}/${GITHUB_SHA}/${dir}/${file}`;
const images = (locale) => [1, 2, 3].map((n) => `${locale}-${n}.jpg`);
const caption = (locale, source) => posts[locale].replaceAll("SOURCE", source);

async function call(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || data.ok === false)
    throw new Error(`${res.status} ${data.error?.message ?? data.description ?? "unknown error"}`);
  return data;
}
const graph = (p, params) => call(`${G}/${p}`, { method: "POST", body: new URLSearchParams(params) });
const get = (p, fields, token) => call(`${G}/${p}?fields=${fields}&access_token=${encodeURIComponent(token)}`);

let pageToken = META_ACCESS_TOKEN;
try {
  pageToken = (await get(META_PAGE_ID, "access_token", META_ACCESS_TOKEN)).access_token ?? META_ACCESS_TOKEN;
} catch { /* already a Page token */ }

async function facebook() {
  const message = caption("en", "facebook");
  const ids = [];
  try {
    for (const f of images("en"))
      ids.push((await graph(`${META_PAGE_ID}/photos`, { url: raw(f), published: "false", access_token: pageToken })).id);
  } catch (e) {
    console.warn(`facebook: three photos not possible (${e.message}); using slide 1`);
    const one = await graph(`${META_PAGE_ID}/photos`, { url: raw("en-1.jpg"), caption: message, access_token: pageToken });
    return one.post_id ?? one.id;
  }
  const params = { message, access_token: pageToken };
  ids.forEach((id, i) => (params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
  return (await graph(`${META_PAGE_ID}/feed`, params)).id;
}

async function ready(id) {
  for (let i = 0; i < 24; i++) {
    const { status_code } = await get(id, "status_code", pageToken);
    if (status_code === "FINISHED") return;
    if (status_code === "ERROR" || status_code === "EXPIRED") throw new Error(`container ${status_code}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("container not ready");
}
async function instagram() {
  const children = [];
  for (const f of images("en")) {
    const c = await graph(`${META_IG_USER_ID}/media`, { image_url: raw(f), is_carousel_item: "true", access_token: pageToken });
    await ready(c.id);
    children.push(c.id);
  }
  // Links in Instagram captions are not clickable: show the address without tracking tags.
  const text = posts.en.replace(/\?utm_source=SOURCE\S*/g, "");
  const box = await graph(`${META_IG_USER_ID}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: text, access_token: pageToken });
  await ready(box.id);
  return (await graph(`${META_IG_USER_ID}/media_publish`, { creation_id: box.id, access_token: pageToken })).id;
}

async function telegram(locale) {
  const form = new FormData();
  form.append("chat_id", process.env[`TELEGRAM_CHAT_ID_${locale.toUpperCase()}`]);
  form.append("media", JSON.stringify(images(locale).map((f, i) => ({
    type: "photo", media: `attach://p${i}`, ...(i === 0 ? { caption: caption(locale, "telegram") } : {}),
  }))));
  images(locale).forEach((f, i) => form.append(`p${i}`, new Blob([fs.readFileSync(path.join(dir, f))]), f));
  const r = await call(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMediaGroup`, { method: "POST", body: form });
  return r.result[0].message_id;
}

const targets = {
  facebook: facebook, instagram: instagram,
  "telegram-en": () => telegram("en"), "telegram-zh": () => telegram("zh"), "telegram-es": () => telegram("es"),
};

if (dry) {
  const show = async (label, fn) => { try { console.log(`${label}: ${await fn()}`); } catch (e) { console.log(`${label}: NOT READY (${e.message})`); process.exitCode = 1; } };
  await show("facebook page", async () => (await get(META_PAGE_ID, "name", pageToken)).name);
  const { FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN } = process.env;
  if (FB_PAGE_ID) await show("promo-job facebook page", async () =>
    `${(await get(FB_PAGE_ID, "name", FB_PAGE_ACCESS_TOKEN)).name} (${FB_PAGE_ID === META_PAGE_ID ? "same page" : "DIFFERENT page"})`);
  await show("instagram", async () => "@" + (await get(META_IG_USER_ID, "username", pageToken)).username);
  for (const l of ["en", "zh", "es"]) await show(`telegram ${l}`, async () => {
    const c = (await call(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getChat?chat_id=${encodeURIComponent(process.env[`TELEGRAM_CHAT_ID_${l.toUpperCase()}`])}`)).result;
    return `${c.title} ${c.username ? "@" + c.username : ""}`;
  });
  for (const l of ["en", "zh", "es"]) for (const f of images(l)) {
    const r = await fetch(raw(f), { method: "HEAD" });
    if (!r.ok) { console.log(`image ${f}: HTTP ${r.status}`); process.exitCode = 1; }
  }
  console.log(`already posted: ${Object.keys(log).join(", ") || "nothing"}`);
} else {
  for (const [target, fn] of Object.entries(targets)) {
    if (log[target]) { console.log(`- ${target} already posted, skipped`); continue; }
    try { record(target, await fn()); } catch (e) { console.error(`✗ ${target}: ${e.message}`); process.exitCode = 1; }
  }
}

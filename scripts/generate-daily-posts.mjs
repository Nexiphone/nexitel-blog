#!/usr/bin/env node
/**
 * Daily blog post generator using the Anthropic API.
 *
 * Generates 2 fresh SEO blog posts about Nexitel Blue/Purple plans in EN/ZH/ES
 * (6 files total) and writes them to posts/{en,zh,es}/.
 *
 * Required env: ANTHROPIC_API_KEY
 *
 * Usage: node scripts/generate-daily-posts.mjs
 */

import Anthropic from "@anthropic-ai/sdk";
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { fetchPlanPrices, validatePost, INCLUDES_BY_NAME } from "./lib/validate-post.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { publishPostToDb } from "./lib/publish-db.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const POSTS_DIR = join(ROOT, "posts");
const IMAGES_DIR = join(ROOT, "public", "images", "blog");

/**
 * Ledger of Pexels photo IDs already used as a cover, committed to the repo so
 * it survives between CI runs.
 *
 * Without it every run asked Pexels for a query and took photos[0], which meant
 * two posts on related topics got byte-identical covers. That is how the blog
 * ended up with 224 posts sharing 22 images.
 */
const PHOTO_LEDGER = join(__dirname, "used-photo-ids.json");

// English only. nexitel.us retail targets customers in the United States, so
// new posts ship in one language. Existing Chinese and Spanish posts stay
// published and served - nothing is deleted - they just stop being produced.
const LOCALES = ["en"];

function readLedger() {
  try {
    const raw = JSON.parse(readFileSync(PHOTO_LEDGER, "utf8"));
    return new Map(Object.entries(raw));
  } catch {
    return new Map();
  }
}

function writeLedger(ledger) {
  const obj = Object.fromEntries([...ledger.entries()].sort());
  writeFileSync(PHOTO_LEDGER, JSON.stringify(obj, null, 2) + "\n");
}

/**
 * Publish the cover to Supabase Storage and return its public URL.
 *
 * nexitel.us serves images from its own public/ directory, which this repo
 * cannot write to - so a cover saved only here would render as a broken image
 * on the live site. Storage is the one place both sites can read, and the
 * generator already holds the credentials for it, so no new token is needed.
 *
 * Returns null on any failure; the caller then skips the post rather than
 * shipping it with a cover the site cannot load.
 */
async function uploadCover(slug, buf) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.warn("  SUPABASE_URL / SERVICE_ROLE_KEY not set - cannot publish cover");
    return null;
  }
  try {
    const db = createClient(url, key, { auth: { persistSession: false } });
    const path = `${slug}.jpg`;
    const { error } = await db.storage
      .from("blog-images")
      .upload(path, buf, { contentType: "image/jpeg", upsert: true });
    if (error) {
      console.warn(`  storage upload failed: ${error.message}`);
      return null;
    }
    return db.storage.from("blog-images").getPublicUrl(path).data.publicUrl;
  } catch (err) {
    console.warn(`  storage upload threw: ${err.message}`);
    return null;
  }
}

/** sha1 of every cover already on disk, so a repeat cannot slip through. */
function hashesOfExistingImages() {
  const out = new Set();
  if (!existsSync(IMAGES_DIR)) return out;
  for (const name of readdirSync(IMAGES_DIR)) {
    if (!/\.(jpg|jpeg|png|webp)$/i.test(name)) continue;
    try {
      out.add(createHash("sha1").update(readFileSync(join(IMAGES_DIR, name))).digest("hex"));
    } catch {}
  }
  return out;
}

/**
 * Fetch an UNUSED on-topic landscape photo and save it as <slug>.jpg.
 *
 * Returns null when no key, no query, no unused result, or any failure. The
 * caller must then SKIP the post: there is deliberately no static fallback
 * pool, because falling back is precisely what produced the duplicates.
 */
async function fetchAndSaveImage(slug, query) {
  const key = process.env.PEXELS_API_KEY;
  if (!key || !query) return null;
  const ledger = readLedger();
  const used = new Set(ledger.values());
  try {
    // per_page=30 (not 15) so there is room to skip past already-used photos.
    const res = await fetch(
      `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=30&orientation=landscape`,
      { headers: { Authorization: key } },
    );
    if (!res.ok) return null;
    const data = await res.json();
    const photos = Array.isArray(data.photos) ? data.photos : [];
    // Two independent guards, because the ID ledger alone is not enough: the
    // one-off backfill that gave the existing posts their covers never recorded
    // its photo IDs, so the ledger cannot know about them. Hashing the bytes
    // catches a duplicate whatever its ID says.
    const existingHashes = hashesOfExistingImages();
    for (const p of photos) {
      if (used.has(String(p.id))) continue;
      const src = p.src?.landscape || p.src?.large2x || p.src?.large;
      if (!src) continue;
      const imgRes = await fetch(src);
      if (!imgRes.ok) continue;
      const buf = Buffer.from(await imgRes.arrayBuffer());
      const hash = createHash("sha1").update(buf).digest("hex");
      if (existingHashes.has(hash)) {
        console.warn(`  candidate is byte-identical to an existing cover - trying the next`);
        continue;
      }
      // Keep a copy in the repo (it is what the hash guard reads on the next
      // run) AND publish it where the live site can actually fetch it.
      if (!existsSync(IMAGES_DIR)) mkdirSync(IMAGES_DIR, { recursive: true });
      writeFileSync(join(IMAGES_DIR, `${slug}.jpg`), buf);
      const publicUrl = await uploadCover(slug, buf);
      if (!publicUrl) return null;
      ledger.set(slug, String(p.id));
      writeLedger(ledger);
      return publicUrl;
    }
    console.warn(`  no UNUSED photo for "${query}" - skipping rather than repeating`);
    return null;
  } catch {
    return null;
  }
}

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ERROR: ANTHROPIC_API_KEY not set");
  process.exit(1);
}

const client = new Anthropic({ apiKey });


const today = new Date().toISOString().split("T")[0];

// Get list of existing slugs to avoid duplicates
function getExistingSlugs() {
  const slugs = new Set();
  for (const locale of LOCALES) {
    const dir = join(POSTS_DIR, locale);
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        if (file.endsWith(".mdx") || file.endsWith(".md")) {
          slugs.add(file.replace(/\.mdx?$/, ""));
        }
      }
    }
  }
  return [...slugs].sort();
}

const existingSlugs = getExistingSlugs();
console.log(`Found ${existingSlugs.length} existing posts.`);

/**
 * The 12 most recently published titles.
 *
 * Slugs alone do not prevent a near-duplicate: the generator produced both
 * "How Long Does Porting Your Number to Prepaid Take?" and "How Long Does
 * Prepaid Number Porting Actually Take?" - different slugs, same question.
 * Titles let the model see what has actually been answered recently, and
 * running it several times in a row stops concentrating on one cluster.
 */
async function recentTitles() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return [];
  try {
    const db = createClient(url, key, { auth: { persistSession: false } });
    const { data } = await db
      .from("blog_posts")
      .select("title_en,published_at")
      .eq("published", true)
      .order("published_at", { ascending: false })
      .limit(12);
    return (data ?? []).map((r) => r.title_en).filter(Boolean);
  } catch {
    return [];
  }
}
const recent = await recentTitles();

/**
 * Hand-picked topics, taken before the model is asked to invent one.
 *
 * content/topic-queue.json is an array of objects shaped like the model's own
 * output: { slug, title, description, category, photoQuery, cluster }. The
 * first entry is used and removed, so a campaign topic can be queued and will
 * go out on the next run rather than waiting for the model to happen upon it.
 */
const TOPIC_QUEUE = join(ROOT, "content", "topic-queue.json");

function takeQueuedTopic() {
  if (!existsSync(TOPIC_QUEUE)) return null;
  try {
    const queue = JSON.parse(readFileSync(TOPIC_QUEUE, "utf8"));
    if (!Array.isArray(queue) || queue.length === 0) return null;
    const [next, ...rest] = queue;
    if (!next?.slug || !next?.title) {
      console.warn("topic-queue: first entry has no slug/title - ignoring it.");
      return null;
    }
    writeFileSync(TOPIC_QUEUE, JSON.stringify(rest, null, 2) + "\n");
    console.log(`topic-queue: using "${next.slug}" (${rest.length} left).`);
    return next;
  } catch (err) {
    console.warn(`topic-queue: unreadable (${err.message}) - ignoring it.`);
    return null;
  }
}

const SYSTEM_PROMPT = `You are an SEO content writer for Nexitel, a US prepaid wireless carrier targeting specific international audiences.

Nexitel offers:
- Nexitel Blue Plans — AT&T network, from $10/mo. Link: https://www.nexitel.us/plans
- Nexitel Purple Plans — T-Mobile network, from $5/mo. Link: https://www.nexitel.us/plans
- All plans page: https://www.nexitel.us/plans
- Buy a plan (eSIM by email): https://www.nexitel.us/activate
- Renew a plan: https://www.nexitel.us/recharge

WHAT NEXITEL DOES NOT DO - never claim otherwise, in any language:
- No porting a number in. Every activation gets a NEW US number. Never write "keep your number", "bring your number" or "port your number to Nexitel".
- No moving a line between Blue and Purple. A different network means a new SIM, plan and number.
- No international roaming on any plan. Abroad, Wi-Fi Calling reaches US numbers over Wi-Fi.
- No auto-renew, autopay or recurring billing. Customers renew every 30 days at /recharge.
- No phone support line and no "611". Support is website chat and email.
- No data-only, IoT, unlimited-data, family or add-on plans. Only the plans in the price list exist.
- Nexitel does not sell or ship physical SIMs online; online purchases are eSIM.
- Do not mention NexiTalk or Nexi Volt.

TARGET AUDIENCES (PRIORITY ORDER):
1. 🇮🇳 INDIANS — students on F-1 visa, H1B workers, tourists, immigrants, families connecting between USA & India. Mention Jio/Airtel/Vi top-ups, calls to India, USIE/H1B/L1 situations.
2. 🇨🇳 CHINESE — international students, recent immigrants, visitors. Mention China Mobile/China Unicom/China Telecom recharge, WeChat alternatives, calling family in China.
3. 🇹🇼 TAIWANESE — students, immigrants, tourists. Mention Chunghwa Telecom (中華電信), Taiwan Mobile, cross-strait communication.
4. 🇦🇪 UAE/DUBAI RESIDENTS — Emirati nationals and expats visiting/moving to USA, sending money to family. Mention du/Etisalat top-ups, Dubai-to-USA travel SIM needs.
5. 🇪🇬 EGYPTIANS — diaspora in USA, students, tourists, families. Mention Vodafone Egypt/Orange Egypt/WE recharges, calling Egypt cheaply.

Write helpful, informative posts that solve REAL problems these audiences face. Each post should:
- Mention specific carrier names in the target country (Jio, China Mobile, Vodafone Egypt, Etisalat, Chunghwa)
- Include specific scenarios (F-1 visa arrival, H1B worker, summer trip home, sending money home)
- Heavily feature Nexitel Blue or Purple plans (or both)
- Be ~80-110 lines of markdown content
- Start with an H2 heading (NOT H1)
- Use H2/H3 for structure
- Include bullet points and numbered lists
- Link to https://www.nexitel.us/plans, https://www.nexitel.us/activate and https://www.nexitel.us/recharge (these are the only valid link targets — never invent other paths)
- End with a strong CTA
- NOT include any "Contact Us" section (handled by the layout)
- Be informative and helpful, not salesy`;

const TOPIC_GENERATION_PROMPT = `Generate 2 candidate SEO blog post topics for Nexitel, a US prepaid wireless carrier. Only ONE will be published — the second is a spare in case the first cannot be produced.

This blog serves ONE audience: people and businesses LOCATED IN THE UNITED STATES who will activate a Nexitel line on nexitel.us.

COUNTRY TARGET - UNITED STATES. Write for a reader who is physically in the US
and can buy today. Use US spelling, US dollars, US carriers and US context
(area codes, state coverage, US retail, US billing). Do not write for a reader
abroad deciding whether to move, visit, or buy a US line from another country.

That includes immigrant and diaspora communities living in the US - a family
in New Jersey calling India is a US customer and a core one. International
CALLING is on-topic; international RESIDENCE is not. The test: could this
reader order a SIM to a US address this week?

Dealer and distributor recruitment is NOT this blog's job - that content lives on the NexiVolt blog. Do not write about becoming a reseller, distributor or master agent, buying SIMs wholesale, reseller economics, or building a SIM resale business. Those topics compete with NexiVolt for the same searches and must not appear here.

Products: Nexitel Blue runs on the AT&T network. Nexitel Purple runs on the T-Mobile network. Both nationwide 5G, prepaid, no contract, no credit check. eSIM sold online; physical SIMs come from dealers. Plans from $5/month. Several Blue plans include calling to 100+ countries. Every line gets a NEW number: Nexitel does not port numbers in. No plan includes international roaming. Plans never auto-renew.

PICK THE TOPIC FROM ONE OF THESE CLUSTERS. These are the only areas with demonstrated search demand — do not invent others:

- PLANS AND PRICING: comparing Blue vs Purple, cheapest US prepaid plans, what $5-$35 a month actually buys, prepaid vs postpaid
- SWITCHING TO PREPAID: leaving a contract, what to check before switching, getting a second US line (Nexitel gives a NEW number - never write about porting a number in)
- INTERNATIONAL: Wi-Fi calling overseas to reach US numbers, international calling included in Blue plans (no Nexitel plan includes roaming - never say it does)
- ESIM: activation, eSIM vs physical SIM, dual SIM, provisioning devices
- DATA: how much data a phone really uses, choosing between Nexitel's 500MB, 1GB, 5GB and 10GB plans (there are no data-only or IoT plans)
- BUSINESS LINES: a company putting its team on US numbers, using a US number from overseas over Wi-Fi, a real carrier line vs a virtual number. Write for the business that USES the lines, never for one reselling them.

HARD RULES:
- Write for someone deciding whether to BUY or RESELL, not for a general reader.
- NO nationality-plus-occupation topics. Nothing shaped like "Indian student", "Filipino nurse", "Taiwanese researcher". That pattern produced hundreds of near-identical posts Google refused to index, and every one has been unpublished.
- NO posts about sending mobile recharge home, remittances, NexiTalk or Nexi Volt. Different products.
- NO posts about porting a number into Nexitel, international roaming, auto-renew, or data-only/IoT plans. Nexitel offers none of these.
- NEVER promise a specific price, allowance or minimum order beyond the ranges above. Pricing, margins and order minimums are never published.
- AT&T and T-Mobile may be named in plain text as the underlying networks. Never imply partnership or endorsement.
- The topic must be answerable concretely. Prefer a real question a buyer types into Google over a broad theme.

DO NOT pick any of these existing topics (filenames):
${existingSlugs.join("\n")}

RECENTLY PUBLISHED - do not answer substantially the same question as any of
these, even with different wording, and prefer a cluster none of them used:
${recent.length ? recent.map((t) => `- ${t}`).join("\n") : "- (none yet)"}

A topic is a duplicate if a reader who found one would consider the other the
same article. "Is eSIM better than a physical SIM?" and "eSIM or physical SIM:
which should you pick?" are the same topic. Pick a genuinely different question.

GOOD EXAMPLES of the shape wanted (generate fresh ones, do not reuse these):
- "Does Wi-Fi calling let a US number work from abroad?"
- "Blue or Purple: which Nexitel network covers your area better"
- "How much data does a phone use in a month on Wi-Fi most of the day"
- "Does Wi-Fi calling work on a US number overseas?"
- "eSIM vs physical SIM for a bulk deployment"
- "What a $15 US prepaid plan actually includes in 2026"

Return ONLY a JSON array (no markdown, no commentary):
[
  {
    "slug": "kebab-case-slug-here-2026",
    "title": "Title in English, under 60 characters",
    "description": "SEO meta description, 150-160 chars",
    "category": "Guide" | "Plans" | "Technology" | "Comparison",
    "photoQuery": "2-4 word stock-photo search query",
    "cluster": "plans" | "switching" | "international" | "esim" | "data" | "business"
  },
  { ... }
]

"photoQuery" must describe a photographable SCENE, not the subject matter — e.g. "warehouse worker scanning", "small shop counter", "person checking phone outdoors". NEVER abstract telecom words like "prepaid", "plan", "SIM", "5G", "coverage"; they do not photograph and produce generic stock. It drives a unique cover photo per post.

The 2 candidates must come from DIFFERENT clusters.`;

/**
 * Pull the answer text out of a response.
 *
 * Claude Sonnet 5.5 runs adaptive thinking by default, so content[0] is usually
 * a thinking block (empty text, since display defaults to "omitted") and
 * content[0].text would be undefined. Always select the text block by type.
 */
function answerText(message) {
  if (message.stop_reason === "refusal") {
    throw new Error(
      `Model refused: ${message.stop_details?.category ?? "unknown"} - ${
        message.stop_details?.explanation ?? "no explanation"
      }`,
    );
  }
  const block = message.content.find((b) => b.type === "text");
  if (!block?.text) {
    throw new Error(
      `No text block in response (stop_reason=${message.stop_reason}, blocks=${message.content
        .map((b) => b.type)
        .join(",")})`,
    );
  }
  return block.text.trim();
}

async function generateTopics() {
  const message = await client.messages.create({
    model: "claude-sonnet-5-5",
    max_tokens: 8000,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: TOPIC_GENERATION_PROMPT }],
  });
  const text = answerText(message);
  // Extract JSON if wrapped in code blocks
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error(`Could not parse topics JSON: ${text}`);
  return JSON.parse(jsonMatch[0]);
}

async function generatePost(topic, locale, planPrices) {
  const localeNames = { en: "English", zh: "Chinese (Simplified)", es: "Spanish" };
  const authors = { en: "Nexitel Team", zh: "Nexitel 团队", es: "Equipo Nexitel" };

  // The ONLY prices the writer is allowed to state, read from the live catalog.
  // Previously the writer was given no price facts at all and invented them -
  // "$6/mo" for a $5 plan, and "$2" plans that do not exist. Validation caught
  // those, but a writer with the real numbers does not produce them.
  const priceFacts = [...planPrices.entries()]
    .map(([name, price]) => {
      // A 3-month promo is paid once for the whole term, never "/month".
      const per = /3-Month Promo/i.test(name) ? " paid once for 90 days" : " for 30 days";
      const includes = INCLUDES_BY_NAME.get(name);
      return `  - ${name}: $${price}${per}${includes ? `. Includes: ${includes}` : ""}`;
    })
    .join("\n");

  // Hard limits restated at the point of writing. The topic brief's rules were
  // not reaching this prompt: it still carried a TARGET COUNTRY instruction
  // telling the writer to reference visa situations and immigration paths -
  // the persona pattern the topic brief bans. That instruction is gone.
  const factsBlock = `VERIFIED PLANS - the ONLY plans, prices and allowances you may state:
${priceFacts}

PRICE RULES:
- Never state a price that is not in the list above. Do not estimate, round, or invent.
- When you name a plan, use that plan's exact price from the list. Do not attach one plan's price to another.
- "Plans from $X" must use the cheapest price in the relevant family.
- If you are unsure of a number, describe it in words instead of giving a figure.

ALLOWANCE RULES:
- State minutes, texts and data exactly as listed after "Includes". Anything not listed there is not included.
- Never name a plan that is not in the list above; it is not on sale.
- Write each plan name exactly as listed, in every language. Never shorten or translate it: "PurpleText Only" and "PurpleText Plus" are two different plans.
- If PurpleTalk + Text is listed, it is for personal use only. Never suggest it for a business, a team, or commercial, automated or bulk use.

NEXITALK HAS NOT LAUNCHED. Do not mention NexiTalk or Nexi Volt at all.

ABSOLUTE PROHIBITIONS - a post breaking any of these is discarded unpublished:
- No nationality-plus-occupation or nationality-plus-group framing. Not "Taiwanese families", not "Indian students", not "Egyptian market". Write for a role (a reseller, a fleet manager, someone switching carriers), never for a nationality.
- No order minimums, minimum quantities, or "start with N SIMs" figures.
- No margins, markups, commissions or reseller profit figures.
- No invented statistics. If you have no source for a number, omit it.
- No porting a number in, no roaming, no auto-renew/autopay, no 611 or phone support, no data-only/IoT plans: Nexitel offers none of these.`;

  const prompt = `Write a complete blog post in ${localeNames[locale]} for the following topic:

Title: ${topic.title}
Slug: ${topic.slug}
Description: ${topic.description}
Category: ${topic.category}
Date: ${today}
${factsBlock}

For ${locale === "en" ? "English" : locale === "zh" ? "Chinese" : "Spanish"}, write the title and description naturally in that language (don't just translate word-for-word — adapt culturally for the target country audience). Use the title and description in the frontmatter in the target language.

Output the COMPLETE MDX file content (frontmatter + body). Frontmatter format:
---
title: "<title in ${localeNames[locale]}>"
description: "<description in ${localeNames[locale]}, 150-160 chars>"
date: "${today}"
category: "${topic.category}"
author: "${authors[locale]}"
image: "PLACEHOLDER"   # overwritten with the fetched cover path
---

Then the body: ~80-110 lines of markdown, starting with H2. Use H2/H3, bullets, numbered lists. Link to https://www.nexitel.us/plans, https://www.nexitel.us/activate and https://www.nexitel.us/recharge only. Do not mention NexiTalk or Nexi Volt. End with a strong CTA. No "Contact Us" section.

Output ONLY the file content, nothing else.`;

  const message = await client.messages.create({
    model: "claude-sonnet-5-5",
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
  });
  return answerText(message);
}

async function main() {
  console.log(`Generating posts for ${today}...`);

  // Read the live plan catalog up front. If it cannot be read the run stops:
  // publishing prices we cannot verify is how $6 reached a page for a $5 plan.
  let planPrices;
  try {
    planPrices = await fetchPlanPrices();
    console.log(`Plan catalog: ${planPrices.size} plans loaded for validation.`);
  } catch (err) {
    console.error(`ABORT: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const queued = takeQueuedTopic();
  const topics = queued ? [queued] : await generateTopics();
  console.log("Generated topics:", topics.map((t) => t.slug));

  // ONE post per run. The model returns two candidates so that a topic whose
  // cover cannot be sourced does not cost the whole run - the second is a
  // spare, not a second publication. Two runs a week is the cadence; the old
  // daily-times-three-locales pace is what produced the corpus Google refused
  // to index.
  let published = 0;
  for (const topic of topics) {
    if (published >= 1) break;
    // Every post gets its OWN photo or it does not ship. There is no shared
    // fallback pool any more: a skipped post costs one slot, a repeated cover
    // costs the whole set its credibility as original content.
    const imagePath = await fetchAndSaveImage(topic.slug, topic.photoQuery || topic.title);
    if (!imagePath) {
      console.warn(`SKIP ${topic.slug}: no unique cover image available.`);
      continue;
    }
    console.log(`Image for ${topic.slug}: ${imagePath}`);

    // Collect each locale's MDX so we can mirror the post to the DB after the
    // files are on disk.
    const perLocale = {};
    for (const locale of LOCALES) {
      console.log(`Writing ${locale}/${topic.slug}.mdx`);
      let content = await generatePost(topic, locale, planPrices);
      // Force the frontmatter image to the resolved path so every locale shares
      // the same cover and the LLM can't drift from the chosen photo.
      content = content.replace(/^image:\s*.*$/m, `image: "${imagePath}"`);
      const dir = join(POSTS_DIR, locale);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${topic.slug}.mdx`), content + "\n", "utf8");
      perLocale[locale] = content;
    }

    // The brief states its rules as prohibitions, and the model does not always
    // honour them. This is where they are actually enforced.
    const check = validatePost(
      {
        title: topic.title,
        description: topic.description,
        body: perLocale.en ?? "",
      },
      planPrices,
    );
    if (!check.ok) {
      console.warn(`SKIP ${topic.slug}: failed validation, not published.`);
      for (const problem of check.problems) console.warn(`   - ${problem}`);
      continue;
    }

    // Files are written (the source of truth). Now mirror to Supabase.
    // A DB failure must NEVER break the .mdx/git flow — log and continue.
    try {
      await publishPostToDb(topic.slug, perLocale);
    } catch (err) {
      console.error(
        `DB publish failed for ${topic.slug} (continuing):`,
        err?.message ?? err,
      );
    }

    published++;
    console.log(`Published ${topic.slug} (cluster: ${topic.cluster ?? "n/a"})`);
  }

  if (published === 0) {
    console.warn("No post published this run - no candidate had a usable cover.");
  }

  console.log(`\nDone. Created ${topics.length * 3} files for ${topics.length} posts.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

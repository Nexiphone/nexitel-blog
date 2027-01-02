/**
 * Gate a generated post before it is published.
 *
 * The topic brief in generate-daily-posts.mjs states its rules as prohibitions
 * ("NO nationality-plus-occupation topics", "never publish a minimum order").
 * The first unattended run broke three of them at once: it published a section
 * headed "Minimum Order Quantities", a "Taiwanese Immigrant and Tourist Market"
 * segment, and priced Nexitel Purple at $6/mo when the plan is $5.
 *
 * A prohibition in a prompt is a request, not a constraint. This module is the
 * constraint: the post is checked against the rules and against the live plan
 * catalog, and anything that fails is not published.
 */

/** price -> the data allowances sold at that price ("1GB", "500MB", "none"). */
export const DATA_BY_PRICE = new Map();

/** plan name -> the data allowance that plan includes ("1GB", "500MB", "none"). */
export const DATA_BY_NAME = new Map();

/** plan name -> { talk, text }: "unlimited", a number, or null (not included). */
export const TALK_TEXT_BY_NAME = new Map();

/** plan name -> what it includes, in the catalog's own words, for the writer. */
export const INCLUDES_BY_NAME = new Map();

/**
 * Every plan Nexitel has or is about to have. One that is named in a post but
 * missing from the live catalog is hidden or withdrawn, so a reader could not
 * buy it - and with no catalog entry nothing else here could check it.
 */
const ALL_PLANS = [
  "PurpleStart", "PurpleText Only", "PurpleText Plus", "PurpleTalk + Text", "PurpleMax",
  "BlueDom", "BlueTalk Global", "BlueConnect", "BluePremium", "BluePro",
  // Names used until the rename of 2027-01 (owner). Once the catalog has the
  // new ones, a post that still uses an old name is stopped.
  "PurpleText", "PurpleData", "PurpleTalk",
];

/** Any plan name, as a regex source. Longest first: "PurpleText Plus" is not "PurpleText". */
const ANY_PLAN = [...ALL_PLANS]
  .sort((a, b) => b.length - a.length)
  .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

/**
 * Old prices that end on 2027-01-01 (owner, 2026-12-29). While the live
 * catalog still shows one, the plan is treated as not for sale, so a post
 * written just before the change does not go out with a price about to be wrong.
 */
const ENDING_PRICES = new Map([
  ["Nexitel Purple PurpleData", 12],
  ["Nexitel Purple PurpleData 3-Month Promo", 30],
]);

/** Live plan catalog, read from the Product markup on /plans. */
export async function fetchPlanPrices(origin = "https://www.nexitel.us") {
  const res = await fetch(`${origin}/plans`, {
    headers: { "user-agent": "nexitel-blog-validator" },
  });
  if (!res.ok) throw new Error(`could not read plan catalog: HTTP ${res.status}`);
  return loadCatalog(await res.text());
}

/** Parse /plans HTML into name -> price, and refill the allowance maps. */
export function loadCatalog(html) {
  for (const m of [DATA_BY_PRICE, DATA_BY_NAME, TALK_TEXT_BY_NAME, INCLUDES_BY_NAME]) m.clear();
  const block = html.match(
    /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (!block) throw new Error("no JSON-LD on /plans");
  const data = JSON.parse(block[1].replace(/\\u003c/g, "<"));
  const out = new Map();
  for (const entry of data.itemListElement ?? []) {
    const p = entry.item;
    if (p?.name && ENDING_PRICES.get(p.name) === Number(p.offers?.price)) continue;
    if (p?.name && p?.offers?.price) out.set(p.name, Number(p.offers.price));
    // Record the data allowance too, so "$15 ... 5 GB" can be checked against
    // what a $15 plan actually includes. A promo claimed exactly that for a
    // plan with 1 GB; 5 GB belongs to the $25 plan.
    if (p?.name && p?.offers?.price) {
      const m = /(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(p.description ?? "");
      const price = Number(p.offers.price);
      const allowance = m ? Number(m[1]) + m[2].toUpperCase() : "none";
      const set = DATA_BY_PRICE.get(price) ?? new Set();
      set.add(allowance);
      DATA_BY_PRICE.set(price, set);
      // Keyed by name as well, so an allowance claimed beside a plan name can
      // be checked in a post that quotes no price at all.
      DATA_BY_NAME.set(p.name, allowance);
      const includes = (p.description ?? "").split(/no credit check\.\s*/i)[1] ?? "";
      if (includes) {
        INCLUDES_BY_NAME.set(p.name, includes.trim());
        const tt = talkAndText(includes);
        if (tt) TALK_TEXT_BY_NAME.set(p.name, tt);
      }
    }
  }
  if (out.size === 0) throw new Error("plan catalog parsed but empty");
  return out;
}

/**
 * Talk and text from a catalog line: "100 Talk + 100 Text", "Unlimited Talk +
 * Text", "Unlimited US texts + 1GB data. Calling minutes not included."
 * The last amount applies to every word up to the next one. Null when the line
 * names neither, so a plan we cannot read is never checked against a guess.
 */
function talkAndText(includes) {
  const out = { talk: null, text: null };
  let found = false;
  for (const sentence of includes.split(/\.\s+/)) {
    if (/international|countr/i.test(sentence)) continue;
    let amount;
    for (const m of sentence.matchAll(
      /(unlimited)|\d+(?:\.\d+)?\s*(?:GB|MB)\b|(\d+)|\b(talk|calls?|minutes?)\b|\b(texts?)\b/gi,
    )) {
      if (m[1]) amount = "unlimited";
      else if (m[2]) amount = Number(m[2]);
      else if (m[3] || m[4]) {
        if (amount === undefined) continue;
        out[m[3] ? "talk" : "text"] = amount;
        found = true;
      } else amount = undefined;
    }
  }
  return found ? out : null;
}

const BANNED = [
  {
    name: "nationality-persona topic",
    re: /\b(indian|chinese|taiwanese|filipino|vietnamese|korean|japanese|egyptian|nigerian|mexican|bangladeshi|pakistani|nepali|sri[- ]lankan|cambodian|thai|arab|latino|hispanic)\s+(immigrant|student|worker|nurse|engineer|researcher|professional|family|families|tourist|visitor|resident|market|community|customers?)\b/i,
    why: "the pattern that produced the 191 unpublished posts",
  },
  {
    name: "order minimum",
    re: /minimum\s+(order|starter|purchase|quantity|quantities)|\b(start|begin|order)\s+with\s+[0-9,]{2,}\s*(sim|card|line|unit)/i,
    why: "order minimums are a dealer conversation, never published",
  },
  {
    name: "price for an unlaunched product",
    // NexiTalk still ships a "SOON" badge in the site nav. A post invented
    // "$4.99/month" for it - twice - and the per-plan price check could not
    // see it because NexiTalk is not in the /plans catalog. No figure may be
    // attached to it until it launches and has a catalog entry.
    re: /NexiTalk(?:[^.]|\.(?=\d)){0,60}\$\d|\$\d(?:[^.]|\.(?=\d)){0,60}NexiTalk/i,
    why: "NexiTalk is unlaunched; quoting a price for it invents a fact",
  },
  {
    name: "dealer-recruitment topic",
    re: /\b(become|becoming)\s+(a|an)\s+(us\s+)?(carrier\s+)?(dealer|distributor|reseller|master agent)\b|\bstart (a|your own) (sim|wireless|prepaid|resale) business\b|\bresell(ing)? (us )?prepaid\b|\breseller (program|economics|margins)\b/i,
    why: "dealer recruitment belongs on the NexiVolt blog, not here",
  },
  {
    name: "port-in promise",
    // Nexitel does not port numbers in; 15 live posts said it did (2026-11-08).
    re: /\b(port|transfer|bring|keep)(ing)?\s+(your|my)\s+(existing\s+|current\s+)?(phone\s+)?number\s+(to|into|over to)\s+nexitel|port my existing number|携号转网至?\s*Nexitel|porta(r|bilidad)[^.]{0,40}a Nexitel/i,
    why: "Nexitel does not port numbers in; every line gets a new number",
  },
  {
    name: "keep-your-number slogan",
    // All six promos ended on "Keep your number", which the rule above could
    // not see because it names no destination (2026-11-30). "To keep your
    // number, recharge" and "keep your number active" are true and must pass.
    re: /(?<!\bto\s)(?<!\bhow to\s)\bkeep(ing)? your\s+(own\s+|old\s+|existing\s+|current\s+|phone\s+)*number\b(?=\s*(?:[.,!;]|$|\r?\n|when you switch))|\b(?:conserva|mant[eé]n) tu (?:propio |mismo )?número(?=\s*(?:[.,!;]|$|\r?\n))|保留原(?:有)?号码|转网[^。\n]{0,8}保留/i,
    why: "Nexitel does not port numbers in; say 'a new US number'",
  },
  {
    name: "roaming promise",
    // The nexitel-...-roaming arm skips the match when a negation sits
    // between them, so the correct disclaimer "Nexitel plans do not include
    // international roaming" is not read as a promise of roaming. Without
    // that lookahead this rule flagged 7 published posts for saying the
    // true thing.
    re: /\broaming in \d+\+? countries|\b\d+\+? countries? (of|with) roaming|nexitel(?![^.]{0,80}(?:\b(?:not|never|no|without)\b|n't))[^.]{0,60}\b(includes?|with|offers?)\b[^.]{0,30}roaming|roaming day pass/i,
    why: "no Nexitel plan includes international roaming",
  },
  {
    name: "auto-renew promise",
    // A negation shortly before the phrase makes it a correct disclaimer,
    // not a promise: "there is no auto-renew", "nothing renews
    // automatically". Without the lookbehind this rule flagged 3
    // published posts for stating the policy correctly.
    re: /(?<!\b(?:no|not|never|nothing|without|don't|doesn't)\b[^.]{0,40})(\b(renews?|renewing) automatically\b|\bauto-?renew(s|al)? (is|are)? ?(on|enabled|available)|\bset up auto-?pay\b|\bautopay\b)/i,
    why: "plans never auto-renew; customers renew at /recharge",
  },
  {
    name: "phone support line",
    re: /\b(dial|call)\s+611\b|\b611\b[^.]{0,30}(support|customer service)/i,
    why: "support is chat and email only; there is no 611 line",
  },
  {
    name: "unlaunched or separate product",
    re: /\bNexiTalk\b|\bNexi ?Volt\b/i,
    why: "NexiTalk has not launched and Nexi Volt is a separate business",
  },
  {
    name: "margin or commission",
    re: /\b(profit\s+)?margins?\b|\bmarkup\b|\bcommission\s+(rate|structure|per)\b/i,
    why: "margins are a dealer conversation, never published",
  },
];

/**
 * Every "$N" that sits within 80 characters of a plan name must match that
 * plan's real price. Generic editorial figures ("plans under $20") are left
 * alone - only claims attached to a named product are checked.
 */
/** Every name a plan can be called: its catalog name and its short form. */
function labelsOf(name) {
  const short = name.replace(/^Nexitel (Blue|Purple)\s*/, "");
  return [...new Set([name, short])].filter(Boolean);
}

/**
 * True when a longer plan name begins at `index`. Without this the 3-month
 * promos are unpostable: "BlueTalk Global" is a prefix of "BlueTalk Global
 * 3-Month Promo", so the $12 base plan's rule claims the promo's $30 and
 * reports it as wrong, even though the catalog holds both plans with both
 * prices. Shared by the price and the allowance checks, which have the same
 * problem.
 */
function makeMoreSpecificAt(text, prices) {
  const everyLabel = [];
  for (const [name] of prices) everyLabel.push(...labelsOf(name));
  return (label, index) =>
    everyLabel.some(
      (other) =>
        other.length > label.length &&
        text.slice(index, index + other.length).toLowerCase() === other.toLowerCase(),
    );
}

/**
 * True when the figure at the end of `match` belongs to another plan: one named
 * between this plan and the figure, or right after it ("from the $8 PurpleData
 * to the $35 BluePro"). That plan's own check covers the first form.
 */
function belongsToAnotherPlan(text, match, label) {
  const between = match[0].slice(label.length);
  const after = text.slice(match.index + match[0].length).slice(0, 40);
  return (
    new RegExp(ANY_PLAN, "i").test(between) ||
    new RegExp(`^\\s*(?:Nexitel (?:Blue|Purple)\\s+)?(?:${ANY_PLAN})`, "i").test(after)
  );
}

function priceProblems(text, prices) {
  const problems = [];
  const moreSpecificAt = makeMoreSpecificAt(text, prices);

  for (const [name, price] of prices) {
    for (const label of labelsOf(name)) {
      const re = new RegExp(
        `${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^.$\\n]{0,80}\\$(\\d+(?:\\.\\d{2})?)`,
        "gi",
      );
      let m;
      while ((m = re.exec(text))) {
        const claimed = Number(m[1]);
        // The text names a longer plan here; that plan's own rule checks it.
        if (moreSpecificAt(label, m.index)) continue;
        if (belongsToAnotherPlan(text, m, label)) continue;
        if (claimed !== price) {
          problems.push(
            `priced "${label}" at $${claimed}; the catalog says $${price}`,
          );
        }
      }
    }
  }
  // Family-level claims: "Nexitel Purple plans from $6/mo". The family name is
  // not a catalog entry, so the per-plan check above never sees it - which is
  // exactly how the $6 claim reached the live site when PurpleStart is $5.
  for (const family of ["Blue", "Purple"]) {
    const inFamily = [...prices.entries()]
      .filter(([n]) => n.includes(`Nexitel ${family}`))
      .map(([, v]) => v);
    if (inFamily.length === 0) continue;
    const valid = new Set(inFamily);
    const cheapest = Math.min(...inFamily);

    const fromRe = new RegExp(`Nexitel ${family}[^.$]{0,60}from \\$(\\d+)`, "gi");
    let m;
    while ((m = fromRe.exec(text))) {
      if (Number(m[1]) !== cheapest) {
        problems.push(
          `said Nexitel ${family} starts "from $${m[1]}"; cheapest in that family is $${cheapest}`,
        );
      }
    }

    const nearRe = new RegExp(`Nexitel ${family}[^.$]{0,60}\\$(\\d+)`, "gi");
    while ((m = nearRe.exec(text))) {
      if (!valid.has(Number(m[1]))) {
        problems.push(
          `attached $${m[1]} to Nexitel ${family}; no plan in that family costs that`,
        );
      }
    }
  }

  return problems;
}

/**
 * "$15/month ... 5 GB" - a data figure quoted beside a price where no plan at
 * that price offers it. The price rule cannot catch this: the text names no
 * plan, so it has nothing to match against. Line-scoped, like the price checks.
 */
/**
 * An allowance claimed beside a plan NAME, checked against what that plan
 * actually includes.
 *
 * dataClaimProblems() anchors on a price, so it is blind to any post that
 * quotes none: "PurpleMax is the plan built around a 5GB allowance" went
 * through the gate untouched, because there was no "$" for it to hang on.
 * A figure next to a plan name is a direct product claim whether or not a
 * price is nearby, so unlike the price-anchored check this one runs on
 * articles too, not only promos.
 *
 * Scoped to the sentence the name sits in. The 500MB guide deliberately pairs
 * a no-data plan with a figure across a sentence break to warn readers off -
 * "compare BlueDom. Its talk-and-text benefits should not be mistaken for a
 * 500MB allowance" - and that copy is right. Known gap: a denial inside one
 * sentence ("BlueDom does not include 500MB") is still reported. That is the
 * safe direction to fail, and it asks for a human rather than hiding a claim.
 */
function nameDataProblems(text, prices) {
  const problems = new Set();
  if (DATA_BY_NAME.size === 0) return [];
  const moreSpecificAt = makeMoreSpecificAt(text, prices);

  for (const [name] of prices) {
    const allowed = DATA_BY_NAME.get(name);
    if (!allowed) continue;
    for (const label of labelsOf(name)) {
      const re = new RegExp(
        `${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^.\\n]{0,80}?(\\d+(?:\\.\\d+)?)\\s*(GB|MB)\\b`,
        "gi",
      );
      let m;
      while ((m = re.exec(text))) {
        if (moreSpecificAt(label, m.index)) continue;
        if (belongsToAnotherPlan(text, m, label)) continue;
        const claimed = Number(m[1]) + m[2].toUpperCase();
        if (claimed === allowed) continue;
        problems.add(
          `claimed ${claimed} for ${name}, which includes ` +
            (allowed === "none" ? "no data" : allowed),
        );
      }
    }
  }
  return [...problems];
}

/**
 * Minutes and texts claimed beside a plan name. Live posts gave PurpleStart
 * "250 minutes, 500 texts" and PurpleData "unlimited talk" with nothing to stop
 * them, because only prices and gigabytes were ever checked. A claim runs from
 * the plan's name to the end of the sentence, or to the next plan named.
 */
function talkTextProblems(text, prices) {
  const problems = new Set();
  const moreSpecificAt = makeMoreSpecificAt(text, prices);
  const nextPlan = new RegExp(ANY_PLAN, "i");
  const say = (v, unit) => (v === null ? `no ${unit}` : `${v} ${unit}`);

  for (const [name] of prices) {
    const real = TALK_TEXT_BY_NAME.get(name);
    if (!real) continue;
    // The short form is inside the full name, so it finds both.
    const label = labelsOf(name).at(-1);
    const re = new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    let m;
    while ((m = re.exec(text))) {
      if (moreSpecificAt(label, m.index)) continue;
      // A dot inside a URL or a price does not end the sentence.
      let claim = text.slice(m.index + m[0].length).split(/\n|\.(?=\s|$)/)[0].slice(0, 160);
      claim = claim.split(nextPlan)[0];
      const check = (kind, unit, claimed) => {
        if (claimed !== real[kind]) {
          problems.add(`claimed ${claimed} ${unit} for ${name}, which includes ${say(real[kind], unit)}`);
        }
      };
      const mins = /\b(\d[\d,]*)\s+(?:(?:talk|calling|voice|US)\s+)*(?:minutes?|talk)\b/i.exec(claim);
      if (mins) check("talk", "minutes", Number(mins[1].replace(/,/g, "")));
      const texts = /\b(\d[\d,]*)\s+(?:(?:US|SMS)\s+)*texts?\b/i.exec(claim);
      if (texts) check("text", "texts", Number(texts[1].replace(/,/g, "")));
      // "unlimited talk and text", "unlimited talk/text", "unlimited text"
      const list = /(?<!\bnot )\bunlimited\s+((?:(?:US|domestic|and|talk|text|calls?|calling|minutes|texts|texting|messaging)\b[\s,/&+]*)+)/i.exec(claim);
      if (list) {
        if (/talk|call|minutes/i.test(list[1])) check("talk", "minutes", "unlimited");
        if (/text|messaging/i.test(list[1])) check("text", "texts", "unlimited");
      }
    }
  }
  return [...problems];
}

/** Plans named in the text that nobody can buy right now. */
function unavailablePlanProblems(text, prices) {
  const plansIn = (s) =>
    new Set([...s.matchAll(new RegExp(`\\b(?:${ANY_PLAN})\\b`, "gi"))].map((m) => m[0].toLowerCase()));
  const onSale = plansIn([...prices.keys()].join("\n"));
  const named = plansIn(text);
  return ALL_PLANS.filter((p) => named.has(p.toLowerCase()) && !onSale.has(p.toLowerCase())).map(
    (p) => `named ${p}, which is not on sale on nexitel.us right now`,
  );
}

/** PurpleTalk + Text is for personal use only; the plan's own terms say so. */
function personalUseProblems(text) {
  const hit = text
    .split(/\n|\.(?=\s|$)/)
    .find(
      (s) =>
        /\bPurpleTalk\b/i.test(s) &&
        /\b(business|team|office|employees?|staff|sales reps?|call cent(?:er|re)|commercial|bulk|automated)\b/i.test(s) &&
        !/\b(not|never|no)\b|n't\b/i.test(s),
    );
  return hit ? [`offered PurpleTalk for business use: "${hit.trim().slice(0, 100)}"`] : [];
}

function dataClaimProblems(text) {
  const problems = [];
  if (DATA_BY_PRICE.size === 0) return problems;
  // A promo puts the price on the first line and the allowance in a bullet
  // below it, so a strictly line-scoped check never sees the two together -
  // which is how "$15/month" + "5 GB high-speed data" went out daily. The
  // window is the price line plus the next few lines: wide enough for a promo
  // block, narrow enough not to pair a price with an unrelated figure further
  // down an article.
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const price = /\$(\d+)/.exec(lines[i]);
    if (!price) continue;
    const window = lines.slice(i, i + 7).join("\n");
    // Another price in the window means the second figure may belong to it.
    if ((window.match(/\$\d+/g) ?? []).length > 1) continue;
    const data = /(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(window);
    if (!data) continue;
    const claimed = Number(data[1]) + data[2].toUpperCase();
    const allowed = DATA_BY_PRICE.get(Number(price[1]));
    if (!allowed || allowed.has(claimed)) continue;
    const real = [...allowed].filter((x) => x !== "none");
    problems.push(
      `claimed ${claimed} at $${price[1]}; plans at that price offer ` +
        (real.length ? real.join(" or ") : "no data"),
    );
  }
  return problems;
}

/** Returns { ok, problems }. Never throws on content - only on a missing catalog. */
export function validatePost(
  { title = "", description = "", body = "" },
  prices,
  { checkDataClaims = false } = {},
) {
  const text = `${title}\n${description}\n${body}`;
  const problems = [];

  for (const rule of BANNED) {
    const hit = text.match(rule.re);
    if (hit) problems.push(`${rule.name}: "${hit[0].trim()}" - ${rule.why}`);
  }
  problems.push(...priceProblems(text, prices));
  // Unconditional: a figure beside a plan name claims that plan includes it,
  // in an article as much as in a promo.
  problems.push(...nameDataProblems(text, prices));
  problems.push(...talkTextProblems(text, prices));
  problems.push(...unavailablePlanProblems(text, prices));
  problems.push(...personalUseProblems(text));
  // Promos only. An article legitimately discusses data sizes next to
  // prices ("how to choose between 500MB, 3GB and 10GB plans") without
  // claiming any of them is ours; a promo quoting a figure beside a price
  // is making a direct product claim.
  if (checkDataClaims) problems.push(...dataClaimProblems(text));

  return { ok: problems.length === 0, problems };
}

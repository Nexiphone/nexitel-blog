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

/** Live plan catalog, read from the Product markup on /plans. */
export async function fetchPlanPrices(origin = "https://www.nexitel.us") {
  const res = await fetch(`${origin}/plans`, {
    headers: { "user-agent": "nexitel-blog-validator" },
  });
  if (!res.ok) throw new Error(`could not read plan catalog: HTTP ${res.status}`);
  const html = await res.text();
  const block = html.match(
    /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (!block) throw new Error("no JSON-LD on /plans");
  const data = JSON.parse(block[1].replace(/\\u003c/g, "<"));
  const out = new Map();
  for (const entry of data.itemListElement ?? []) {
    const p = entry.item;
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
    }
  }
  if (out.size === 0) throw new Error("plan catalog parsed but empty");
  return out;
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
/**
 * Markdown link targets, removed: `[PurpleText plan](https://www.nexitel.us/plans)`
 * becomes `PurpleText plan`.
 *
 * The price and allowance checks stop at a sentence boundary, and a URL is
 * full of dots, so a link sitting between a plan name and its figure ended
 * the scan before it reached the claim. That is not an edge case - it is how
 * the generator writes every plan reference, so
 * "[PurpleMax plan](https://www.nexitel.us/plans) at $15/month includes 10GB"
 * passed the gate untouched. Five of the seven wrong allowances in the
 * 500MB-vs-3GB-vs-10GB guide were hidden this way.
 *
 * The banned-phrase rules keep reading the original text, so nothing that
 * matches on a URL changes behaviour.
 */
function flattenLinks(text) {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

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
  // Link targets removed first: a URL between a plan name and its figure ends
  // the sentence scan before the claim is reached.
  const scan = flattenLinks(text);
  problems.push(...priceProblems(scan, prices));
  // Unconditional: a figure beside a plan name claims that plan includes it,
  // in an article as much as in a promo.
  problems.push(...nameDataProblems(scan, prices));
  // Promos only. An article legitimately discusses data sizes next to
  // prices ("how to choose between 500MB, 3GB and 10GB plans") without
  // claiming any of them is ours; a promo quoting a figure beside a price
  // is making a direct product claim.
  if (checkDataClaims) problems.push(...dataClaimProblems(text));

  return { ok: problems.length === 0, problems };
}

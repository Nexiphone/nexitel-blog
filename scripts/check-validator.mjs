/**
 * Self-test for the publish gate.
 *
 * Twice the gate reported a clean PASS on copy it was never checking: the
 * data-allowance check anchors on a "$", so an article that quotes no price
 * slipped through, and "PurpleMax is the plan built around a 5GB allowance"
 * was accepted untouched. A gate is only worth what its negative controls
 * prove, so every rule here is asserted in both directions - copy that must
 * block, and true copy that must not.
 *
 * Run: npm run validate:selftest   (hits the live /plans catalog)
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPlanPrices, loadCatalog, validatePost, DATA_BY_NAME } from "./lib/validate-post.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The rules are tested against a fixed copy of the catalog as it stands from
// 2027-01-01, so a plan switched off on the site cannot break the test.
const M = (d, features) => `$${d}/month prepaid plan. No contract, no credit check. ${features}`;
const CATALOG = {
  "Nexitel Purple PurpleStart": [5, M(5, "100 Talk + 100 Text.")],
  "Nexitel Purple PurpleStart 3-Month Promo": [12, "3-month prepaid promo: $12.00 paid once for 3 × 30 days ($4.00 per 30 days). No recurring billing, no credit check. 100 Talk + 100 Text. 3 × 30 days — Paid once."],
  "Nexitel Purple PurpleText Plus": [9, M(9, "300 Talk + Unlimited Text.")],
  "Nexitel Purple PurpleText Only": [8, M(8, "Unlimited US texts + 1GB data. Calling minutes not included..")],
  "Nexitel Purple PurpleTalk + Text": [12, M(12, "Unlimited US calls and texts for personal use. No data. Commercial, automated or bulk use not allowed..")],
  "Nexitel Purple PurpleMax": [15, M(15, "Unlimited Talk + Text — 500MB.")],
  "Nexitel Blue BlueDom": [10, M(10, "Unlimited Talk + Text.")],
  "Nexitel Blue BlueTalk Global": [12, M(12, "Unlimited Talk + Text. International calling — 100+ countries.")],
  "Nexitel Blue BlueTalk Global 3-Month Promo": [30, "3-month prepaid promo: $30.00 paid once for 3 × 30 days ($10.00 per 30 days). No recurring billing, no credit check. Unlimited Talk + Text. International calling — 100+ countries."],
  "Nexitel Blue BlueConnect": [15, M(15, "Unlimited Talk + Text. International calling — 100+ countries. 1GB data.")],
  "Nexitel Blue BluePremium": [25, M(25, "Unlimited Talk + Text. International calling — 100+ countries. 5GB data.")],
  "Nexitel Blue BluePro": [35, M(35, "Unlimited Talk + Text. International calling — 100+ countries. 10GB data.")],
};
const page = (catalog) =>
  `<script type="application/ld+json">${JSON.stringify({
    itemListElement: Object.entries(catalog).map(([name, [price, description]]) => ({
      item: { name, description, offers: { price } },
    })),
  })}</script>`;
let prices = loadCatalog(page(CATALOG));
let failures = 0;

function expect(label, body, shouldBlock) {
  const v = validatePost({ title: "", description: "", body }, prices);
  const pass = shouldBlock ? !v.ok : v.ok;
  if (!pass) {
    failures++;
    console.log(`FAIL  expected ${shouldBlock ? "BLOCK" : "PASS"}: ${label}`);
    v.problems.forEach((p) => console.log(`        ${p}`));
  }
}

// --- allowance claimed beside a plan name --------------------------------
// Each of these names a plan and a figure with no price anywhere, which is
// exactly the shape the price-anchored check cannot see.
expect("PurpleMax at 5GB", "PurpleMax is the plan built around a 5GB allowance.", true);
expect("PurpleText Only at 5GB", "With PurpleText Only you get 5GB to use.", true);
expect("BlueDom given data", "BlueDom includes 500MB of data each month.", true);
expect("PurpleStart given data", "PurpleStart gives you 500MB.", true);
expect("full catalog name", "Nexitel Purple PurpleMax comes with 1GB.", true);
expect("promo given data", "The BlueTalk Global 3-Month Promo includes 2GB.", true);

expect("PurpleMax at 500MB", "PurpleMax is the plan built around a 500MB allowance.", false);
expect("PurpleText Only at 1GB", "PurpleText Only includes 1GB of data.", false);
expect("BlueConnect at 1GB", "BlueConnect includes 1GB of data.", false);
expect("BluePremium at 5GB", "BluePremium includes 5GB of data.", false);
expect("BluePro at 10GB", "BluePro includes 10GB of data.", false);

// A guide may name a no-data plan and a figure in adjacent sentences to warn
// readers off. That copy is correct and must not block.
expect(
  "warn-off across a sentence break",
  "For domestic talk and text, compare BlueDom. Its talk-and-text benefits should not be mistaken for a 500MB allowance.",
  false,
);
expect(
  "warn-off, second form",
  "Check PurpleStart's finite allowances. Do not choose it expecting 500MB of data.",
  false,
);

// --- price claims ---------------------------------------------------------
expect("wrong base price", "Nexitel Purple PurpleStart is $6/month.", true);
expect("right base price", "Nexitel Purple PurpleStart is $5/month.", false);
// "BlueTalk Global" is a prefix of "BlueTalk Global 3-Month Promo"; the longer
// plan's own price must not be reported against the shorter plan.
expect("promo price, longer name wins", "The BlueTalk Global 3-Month Promo is $30.", false);

expect("PurpleText Only old price", "PurpleText Only is $12/month.", true);
expect("PurpleText Only new price", "PurpleText Only is $8/month.", false);
expect("price of the plan named after it", "Any data plan, from the $8 PurpleText Only plan to the $35 BluePro plan.", false);
expect("second plan's wrong price", "Pick PurpleStart or PurpleText Only at $12/month.", true);
expect("second plan's data", "BlueTalk Global has no data but PurpleText Only includes 1GB.", false);
expect("PurpleTalk + Text wrong price", "PurpleTalk + Text costs $10/month.", true);
expect("PurpleTalk + Text price", "PurpleTalk + Text costs $12/month.", false);

// --- minutes and texts ----------------------------------------------------
// The first four are sentences that were live on the blog.
expect("PurpleStart 250 minutes", "- **PurpleStart** — $5/month: 250 minutes, 500 texts, no data", true);
expect("PurpleStart unlimited", "PurpleStart costs $5/month with unlimited talk and text.", true);
expect("PurpleText Plus 500 minutes", "- **PurpleText Plus** — $9/month: Unlimited text, 500 minutes, no data", true);
expect("PurpleText Only with calling", "- **PurpleText Only** — $8/month: Unlimited talk/text, 1GB data", true);
expect("PurpleText Only with minutes", "PurpleText Only gives you 1GB and 200 minutes.", true);
expect("PurpleStart right", "PurpleStart is $5/month with 100 minutes and 100 texts.", false);
expect("PurpleText Plus right", "PurpleText Plus is $9/month with 300 minutes and unlimited texts.", false);
expect("PurpleText Only right", "PurpleText Only is $8/month: unlimited text and 1GB data, no calling minutes.", false);
expect("PurpleTalk + Text right", "PurpleTalk + Text is $12/month with unlimited talk and text and no data.", false);
expect("PurpleTalk + Text given data", "PurpleTalk + Text includes 1GB of data.", true);
expect("next plan's allowance", "PurpleStart is the cheapest, while BlueDom has unlimited talk and text.", false);
expect("3-month promo right", "The PurpleStart 3-Month Promo is $12 and includes 100 minutes.", false);

// --- PurpleTalk + Text is personal use only --------------------------------------
expect("PurpleTalk + Text for a team", "PurpleTalk + Text suits a small sales team.", true);
expect("PurpleTalk + Text terms", "PurpleTalk + Text is for personal use and is not for business or bulk calling.", false);

// --- a plan that is not on sale -------------------------------------------
const { "Nexitel Purple PurpleText Only": _d, "Nexitel Purple PurpleTalk + Text": _t, ...hidden } = CATALOG;
prices = loadCatalog(page(hidden));
expect("hidden PurpleText Only", "PurpleText Only is a good choice for texting.", true);
expect("hidden PurpleTalk + Text", "Pick PurpleTalk + Text for calls.", true);
expect("visible plan", "PurpleMax is a good choice.", false);
// The day before the change the catalog still says $12: neither price may ship.
prices = loadCatalog(page({ ...hidden, "Nexitel Purple PurpleData": [12, M(12, "Unlimited Text — 1GB Data.")] }));
expect("ending price", "PurpleData is $12/month.", true);
expect("price not live yet", "PurpleData is $8/month.", true);
prices = loadCatalog(page(CATALOG));

// --- old plan names after the rename --------------------------------------
expect("old name PurpleText", "PurpleText is $9/month.", true);
expect("old name PurpleData", "PurpleData is a good choice for texting.", true);
expect("PurpleText Only at the Plus price", "PurpleText Only is $9/month.", true);
expect("both new names", "PurpleText Only is $8/month and PurpleText Plus is $9/month.", false);
expect("new names in Chinese", "**PurpleText Only** - $8/月:无限短信和1GB流量", false);
// Until the rename is run the live catalog has the old names: those must pass.
prices = loadCatalog(page({ "Nexitel Purple PurpleText": CATALOG["Nexitel Purple PurpleText Plus"] }));
expect("old name before the rename", "PurpleText is $9/month with 300 minutes.", false);
expect("new name before the rename", "PurpleText Plus is $9/month.", true);
prices = loadCatalog(page(CATALOG));

// --- banned topics --------------------------------------------------------
expect("dealer margin", "Dealers earn a 40% margin on every activation.", true);
expect("port-in promise", "You can keep your existing phone number.", true);

// --- live promos must all still pass, against the live catalog ------------
prices = await fetchPlanPrices();
for (const f of readdirSync(join(ROOT, "promos/en")).filter((f) => f.endsWith(".md"))) {
  expect(`promo ${f}`, readFileSync(join(ROOT, "promos/en", f), "utf8"), false);
}

if (DATA_BY_NAME.size === 0) {
  failures++;
  console.log("FAIL  catalog produced no per-plan allowances");
}

console.log(
  failures
    ? `\n${failures} failure(s) - the gate is not enforcing what it claims.`
    : `gate self-test OK (${DATA_BY_NAME.size} plans in catalog)`,
);
process.exit(failures ? 1 : 0);

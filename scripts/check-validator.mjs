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
import { fetchPlanPrices, validatePost, DATA_BY_NAME } from "./lib/validate-post.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const prices = await fetchPlanPrices();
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
expect("PurpleData at 5GB", "With PurpleData you get 5GB to use.", true);
expect("BlueDom given data", "BlueDom includes 500MB of data each month.", true);
expect("PurpleStart given data", "PurpleStart gives you 500MB.", true);
expect("full catalog name", "Nexitel Purple PurpleMax comes with 1GB.", true);
expect("promo given data", "The BlueTalk Global 3-Month Promo includes 2GB.", true);

expect("PurpleMax at 500MB", "PurpleMax is the plan built around a 500MB allowance.", false);
expect("PurpleData at 1GB", "PurpleData includes 1GB of data.", false);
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

// --- claims hidden behind a markdown link --------------------------------
// The generator writes every plan reference as a link, and a URL is full of
// dots, so these ended the sentence scan before the claim was reached.
expect(
  "allowance behind a link",
  "- [PurpleMax plan](https://www.nexitel.us/plans) at $15/month includes 10GB on T-Mobile's network",
  true,
);
expect(
  "price behind a link",
  "- [PurpleStart plan](https://www.nexitel.us/plans) costs $6/month",
  true,
);
expect(
  "true claim behind a link still passes",
  "- [PurpleMax plan](https://www.nexitel.us/plans) at $15/month includes 500MB on T-Mobile's network",
  false,
);

// --- price claims ---------------------------------------------------------
expect("wrong base price", "Nexitel Purple PurpleStart is $6/month.", true);
expect("right base price", "Nexitel Purple PurpleStart is $5/month.", false);
// "BlueTalk Global" is a prefix of "BlueTalk Global 3-Month Promo"; the longer
// plan's own price must not be reported against the shorter plan.
expect("promo price, longer name wins", "The BlueTalk Global 3-Month Promo is $30.", false);

// --- banned topics --------------------------------------------------------
expect("dealer margin", "Dealers earn a 40% margin on every activation.", true);
expect("port-in promise", "You can keep your existing phone number.", true);

// --- live promos must all still pass -------------------------------------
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

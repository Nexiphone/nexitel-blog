/**
 * Run the publish gate over one post on disk, by slug.
 *
 * Used by the resync workflow so a post cannot be pushed to the live record
 * while it still contradicts the plan catalog - the failure mode that put
 * three wrong data allowances on the site in the first place.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPlanPrices, validatePost } from "./lib/validate-post.mjs";

const slug = process.argv[2];
if (!slug) {
  console.error("usage: node scripts/check-post.mjs <slug>");
  process.exit(2);
}
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let checked = 0;
let problems = [];
for (const locale of ["en", "zh", "es"]) {
  const file = join(ROOT, "posts", locale, `${slug}.mdx`);
  if (!existsSync(file)) continue;
  checked++;
  const v = validatePost({ body: readFileSync(file, "utf8") }, await fetchPlanPrices());
  for (const p of new Set(v.problems)) problems.push(`${locale}: ${p}`);
}
if (checked === 0) {
  console.error(`no post found for slug "${slug}"`);
  process.exit(2);
}
if (problems.length) {
  console.error(`${slug} fails the gate:`);
  problems.forEach((p) => console.error(`  ${p}`));
  process.exit(1);
}
console.log(`${slug}: gate OK across ${checked} locale file(s)`);

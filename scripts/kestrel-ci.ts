#!/usr/bin/env node
// Scan the Solidity files changed in a pull request with Kestrel and print a Markdown summary for the
// GitHub check page. Runs on the developer's own CI runner; their code never leaves it. $0, no model calls.
// Needs forge and anvil on PATH (the Action installs Foundry).
//
//   node scripts/kestrel-ci.ts <file.sol> [more.sol ...] [--show-exploit] [--fail-on-find]
//   node scripts/kestrel-ci.ts --files-from changed-sol.txt [--show-exploit] [--fail-on-find]
//
// --show-exploit  include the exploit source in the summary (private repos only; logs can be public).
// --fail-on-find  exit non-zero when an exploit is found (default: advisory, exit 0, does not block the PR).
import { appendFileSync, readFileSync } from "node:fs";
import { type CiResult, renderCiSummary, scanCiSource, solFilesToScan } from "@enclaus/scan";

const args = process.argv.slice(2);
const showExploit = args.includes("--show-exploit");
const failOnFind = args.includes("--fail-on-find");
const filesFromIdx = args.indexOf("--files-from");
const paths =
  filesFromIdx !== -1
    ? readFileSync(args[filesFromIdx + 1], "utf8").split("\n").map((s) => s.trim()).filter(Boolean)
    : args.filter((a) => !a.startsWith("--"));

const files = solFilesToScan(paths);
const results: CiResult[] = [];
for (const file of files) {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    continue; // deleted in the PR, or unreadable
  }
  console.error(`kestrel: scanning ${file} ...`); // progress to stderr; never the exploit
  results.push(await scanCiSource(file, source));
}

const summary = renderCiSummary(results, { showExploit });
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");

const foundCount = results.filter((r) => r.verdict === "exploit-found").length;
process.exit(failOnFind && foundCount > 0 ? 1 : 0);

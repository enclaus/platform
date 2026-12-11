// Kestrel CI core: scan the Solidity sources changed in a pull request the same way scan-by-address
// does (auto-setup Scenario, fixed exploit search, $0, no model calls). Built for a GitHub Action that
// runs on the developer's own CI runner, so their code never leaves it. The orchestration lives here,
// with prepareScan, and reuses @enclaus/kestrel's searchExploit; the CLI in scripts/kestrel-ci.ts is a
// thin wrapper. The pure helpers (solFilesToScan, renderCiSummary) have no chain dependency and are unit-tested.
import { PrepareError, type Prepared, type SearchResult, prepareScan, searchExploit } from "@enclaus/kestrel";

export type CiVerdict = "exploit-found" | "none-found" | "could-not-check";

export interface CiResult {
  file: string;
  verdict: CiVerdict;
  tried: number;
  reason: string | null;
  /** Present only when exploit-found; withheld from the summary unless showExploit is set. */
  exploitSource: string | null;
  summary: string;
}

const LIMITS =
  "Not an audit. A result with no exploit is NOT proof the contract is safe. Only contracts Kestrel can deploy on a fresh chain are checked; a contract behind a proxy, or one needing an oracle or other contracts, is reported could-not-check.";

/** Solidity sources a PR would want scanned: `.sol`, minus the obvious test, mock, script and dependency paths. */
export function solFilesToScan(paths: string[]): string[] {
  const skip = /(^|\/)(test|tests|mock|mocks|script|scripts|node_modules|lib|out|cache|artifacts)(\/|$)|\.t\.sol$|\.s\.sol$/i;
  return paths.filter((p) => p.toLowerCase().endsWith(".sol") && !skip.test(p));
}

/** Scan one source with Kestrel's own auto-setup (ignores any Scenario the caller wrote). Never throws. */
export async function scanCiSource(
  file: string,
  source: string,
  opts: { maxCandidates?: number; timeBudgetMs?: number } = {},
): Promise<CiResult> {
  let prepared: Prepared;
  try {
    prepared = await prepareScan({ source, condition: null });
  } catch (error) {
    const reason = error instanceof PrepareError ? error.reason : "could-not-prepare";
    return { file, verdict: "could-not-check", tried: 0, reason, exploitSource: null, summary: `Could not check ${file}: ${reason}.` };
  }
  let result: SearchResult;
  try {
    result = await searchExploit({
      source: prepared.source,
      scenarioEth: prepared.scenarioEth,
      condition: prepared.conditions[0],
      conditions: prepared.conditions,
      guessed: prepared.guessed,
      maxCandidates: opts.maxCandidates ?? 40,
      timeBudgetMs: opts.timeBudgetMs ?? 90_000,
    });
  } catch (error) {
    return { file, verdict: "could-not-check", tried: 0, reason: "setup-reverted", exploitSource: null, summary: `Could not check ${file}: the contract could not be set up on a fresh chain.` };
  }
  if (result.found) {
    return { file, verdict: "exploit-found", tried: result.tried, reason: null, exploitSource: result.exploitSource ?? null, summary: `Kestrel wrote a working exploit against ${file}. Treat it as unsafe and look at the finding before merging.` };
  }
  return { file, verdict: "none-found", tried: result.tried, reason: result.reason ?? null, exploitSource: null, summary: `No working exploit found in ${file} this pass (${result.tried} candidates).` };
}

/** Markdown for the PR check page or comment. The exploit source is withheld unless showExploit (public logs are world-readable). */
export function renderCiSummary(results: CiResult[], opts: { showExploit?: boolean } = {}): string {
  const lines: string[] = ["## Kestrel exploit check"];
  if (results.length === 0) {
    lines.push("", "No Solidity contracts changed in this pull request.");
    return lines.join("\n");
  }
  const found = results.filter((r) => r.verdict === "exploit-found");
  const clean = results.filter((r) => r.verdict === "none-found");
  const skipped = results.filter((r) => r.verdict === "could-not-check");
  lines.push("", `${found.length ? "⚠️" : "✅"} ${found.length} with a working exploit, ${clean.length} none found, ${skipped.length} could not be checked, of ${results.length} contract(s).`, "");
  lines.push("| Contract | Result | Candidates | Note |", "| --- | --- | --- | --- |");
  for (const r of results) {
    const label = r.verdict === "exploit-found" ? "**exploit found**" : r.verdict === "none-found" ? "none found" : "could not check";
    lines.push(`| \`${r.file}\` | ${label} | ${r.tried || "-"} | ${(r.reason ?? "").replace(/\|/g, "/")} |`);
  }
  if (found.length) {
    lines.push("", "### Exploits");
    for (const r of found) {
      lines.push("", `**${r.file}**`);
      if (opts.showExploit && r.exploitSource) lines.push("", "```solidity", r.exploitSource, "```");
      else lines.push("", "_Exploit withheld from the log (logs can be public). Run Kestrel locally, or set `show-exploit: true` on a private repo, to see it._");
    }
  }
  lines.push("", `> ${LIMITS}`);
  return lines.join("\n");
}

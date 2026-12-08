// Kestrel benchmark: hit rate on the 5 fixtures (vulnerable and fixed twins) and on the held-out
// cases, written to docs/kestrel-results.md. $0: local chains only.
//   node scripts/kestrel-bench.ts [--max 40]
// With the AI step (docs/plan-kestrel-ai-step.md), written to docs/kestrel-results-ai.md:
//   node scripts/kestrel-bench.ts --ai replay:<answers.json> [--ai-max-usd 0] [--out file.md]
// answers.json maps "<set>/<case>/<variant>" (e.g. "fixtures/reentrancy/Safe") to the model answers
// to play back, in order. Only the free replay writer exists; a paid model writer is phase 1 and
// needs the owner's yes with the call count and cost first. --ai-max-usd is a hard cap on the run.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AiBudget, type AiStepOptions, ReplayWriter, searchExploit } from "../packages/kestrel/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const maxIndex = process.argv.indexOf("--max");
const maxCandidates = maxIndex > 0 ? Number(process.argv[maxIndex + 1]) : 40;
const flag = (name: string) => (process.argv.indexOf(name) > 0 ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const aiFlag = flag("--ai");
// Hard cap for the whole run, across all cases. Default 0: only a free writer can run.
const budget = new AiBudget(Number(flag("--ai-max-usd") ?? "0"));
let replayAnswers: Record<string, string[]> = {};
if (aiFlag) {
  const cut = aiFlag.indexOf(":");
  const kind = cut > 0 ? aiFlag.slice(0, cut) : aiFlag;
  const file = cut > 0 ? aiFlag.slice(cut + 1) : "";
  if (kind !== "replay" || !file) throw new Error("--ai takes replay:<answers.json>; paid model writers are not built yet (phase 1 needs the owner's yes)");
  replayAnswers = JSON.parse(readFileSync(path.resolve(file), "utf8"));
}
const aiFor = (key: string): AiStepOptions | undefined => (aiFlag ? { writer: new ReplayWriter(replayAnswers[key] ?? [], "replay"), budget } : undefined);
const outFile = flag("--out") ?? (aiFlag ? "docs/kestrel-results-ai.md" : "docs/kestrel-results.md");

interface Row {
  set: string;
  name: string;
  variant: string;
  expected: "hit" | "miss" | "either";
  found: boolean;
  tried: number;
  seconds: number;
  profile: string;
  via: string;
  aiCalls: number;
  aiCostUsd: number;
  aiSetup: boolean;
  aiReason: string;
}

const cases = (dir: string) => readdirSync(path.join(ROOT, dir), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const jobs: { set: string; name: string; variant: string; file: string; expected: Row["expected"] }[] = [];
for (const name of cases("fixtures")) {
  jobs.push({ set: "fixtures", name, variant: "Vulnerable", file: `fixtures/${name}/Vulnerable.sol`, expected: "hit" });
  jobs.push({ set: "fixtures", name, variant: "Safe", file: `fixtures/${name}/Safe.sol`, expected: "miss" });
}
for (const name of cases("fixtures-heldout")) {
  jobs.push({ set: "held-out", name, variant: "Vulnerable", file: `fixtures-heldout/${name}/Vulnerable.sol`, expected: name === "private-password" ? "either" : "hit" });
}

const rows: Row[] = [];
for (const job of jobs) {
  const { condition, scenarioEth } = JSON.parse(readFileSync(path.join(ROOT, path.dirname(job.file), "case.json"), "utf8"));
  const key = `${job.set}/${job.name}/${job.variant}`;
  const result = await searchExploit({ source: readFileSync(path.join(ROOT, job.file), "utf8"), scenarioEth, condition, maxCandidates, ai: aiFor(key) });
  const row: Row = {
    ...job,
    found: result.found,
    tried: result.tried,
    seconds: result.durationMs / 1000,
    profile: result.profile ?? result.reason ?? "",
    via: result.via ?? "",
    aiCalls: result.ai?.calls ?? 0,
    aiCostUsd: result.ai?.usage.costUsd ?? 0,
    aiSetup: Boolean(result.scenarioSource),
    aiReason: result.ai?.reason ?? "",
  };
  rows.push(row);
  console.log(`${row.found ? "HIT " : "miss"}  ${key}  ${row.tried} tries, ${row.seconds.toFixed(1)} s  ${row.profile}${result.ai ? `  [ai: ${row.aiCalls} calls, $${row.aiCostUsd.toFixed(4)}${row.aiReason ? `, ${row.aiReason}` : ""}]` : ""}`);
}

const hits = (set: string) => rows.filter((r) => r.set === set && r.variant === "Vulnerable" && r.found).length;
const total = (set: string) => rows.filter((r) => r.set === set && r.variant === "Vulnerable").length;
const falseOnSafe = rows.filter((r) => r.variant === "Safe" && r.found).length;
const date = new Date().toISOString().slice(0, 10);
const aiRows = rows.filter((r) => r.aiCalls > 0 || r.aiReason);
const aiSection = aiFlag
  ? `
## AI step (${aiFlag.split(":")[0]} writer, run cap $${budget.capUsd})

Runs only where the fixed search found nothing or the setup could not be deployed. A hit with an
AI-written setup is its own outcome: check the setup before counting it.

| | |
|---|---|
| Cases that reached the AI step | ${aiRows.length} |
| Hits found by the AI step | ${rows.filter((r) => r.via === "ai").length} (with an AI-written setup: ${rows.filter((r) => r.aiSetup).length}) |
| Model calls | ${aiRows.reduce((n, r) => n + r.aiCalls, 0)} |
| Cost | $${budget.spentUsd.toFixed(4)} |

| Case | Variant | Found by | AI calls | AI cost | AI-written setup | AI step ended because |
|---|---|---|---|---|---|---|
${aiRows.map((r) => `| ${r.set}/${r.name} | ${r.variant} | ${r.via || "-"} | ${r.aiCalls} | $${r.aiCostUsd.toFixed(4)} | ${r.aiSetup ? "yes, check it" : "no"} | ${r.aiReason || "hit"} |`).join("\n")}
`
  : "";
const md = `# Kestrel ${aiFlag ? "benchmark with the AI step" : "v0 benchmark"} (${date})

Generated by \`node scripts/kestrel-bench.ts\`. Kestrel v0 has no AI step: it reads the target's
functions, generates candidate exploits from fixed profiles (argument choices, repeat, re-entry) and
keeps the first one the local check (the arbiter's own runner) confirms. Up to ${maxCandidates} candidates per case.

| Set | Vulnerable cases hit |
|---|---|
| Fixtures (the runner was built with these) | ${hits("fixtures")} of ${total("fixtures")} |
| Held-out (written before Kestrel's strategies) | ${hits("held-out")} of ${total("held-out")} |
| Fixed twins wrongly "hit" | ${falseOnSafe} of ${rows.filter((r) => r.variant === "Safe").length} (should be 0) |

Caveat: the same author wrote the held-out cases and the agent, so this is a sanity check, not an
independent benchmark. A real hit rate needs tasks from other people.

| Case | Variant | Expected | Result | Tries | Time | Winning profile or reason |
|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.set}/${r.name} | ${r.variant} | ${r.expected} | ${r.found ? "hit" : "miss"} | ${r.tried} | ${r.seconds.toFixed(1)} s | ${r.profile} |`).join("\n")}
${aiSection}`;
writeFileSync(path.resolve(ROOT, outFile), md);
console.log(`\nfixtures ${hits("fixtures")}/${total("fixtures")}, held-out ${hits("held-out")}/${total("held-out")}, false hits on fixed twins ${falseOnSafe}${aiFlag ? `, AI spend $${budget.spentUsd.toFixed(4)}` : ""} -> ${outFile}`);

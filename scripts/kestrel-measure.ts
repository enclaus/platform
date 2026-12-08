// Phase 1 of docs/plan-kestrel-ai-step.md: measure Kestrel's AI step against the bar written in that plan.
// Same path as the scan API: prepareScan, the fixed search (40 candidates, 90 s, fallbacks), then the AI
// step where the fixed search misses or the setup cannot be deployed. The AI step runs twice per case
// (model output varies); the fixed search once (it is deterministic).
//
//   node scripts/kestrel-measure.ts --data <smartbugs-curated folder> [--phase 2] [--dry] [--only <regex>] [--runs 2]
//
// PAID unless --dry: calls OffRouter's Locksley (E2EE v3) with the key in ./offrouter-measure.key (gitignored,
// never printed). Hard caps, enforced in code and kept across restarts in packages/kestrel/.data/measure-ledger.json:
// MAX_CALLS model calls and MAX_USD dollars in total. Approved by the owner 2026-12-08 ("cap $10").
// --dry plays back nothing ($0) to test the flow.
// The smartbugs files are read as text only, never executed from their folder.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Condition } from "@enclaus/core";
import {
  AiBudget,
  type AiStepResult,
  type CandidateWriter,
  ReplayWriter,
  type SearchResult,
  type TargetFunction,
  attackSurface,
  paymentCouldExplain,
  runAiStep,
  searchExploit,
} from "../packages/kestrel/src/index.ts";
import { inspectSource, likelyConditions, prepareScan } from "../scan-api/src/prepare.ts";
import { LocksleyWriter } from "./lib/locksley-writer.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Each phase has its own ledger, results and caps. Phase 1 (2026-12-08): "cap $10". Phase 2 (2026-12-08,
// after the 0.4/0.5 setup fix and the clean fixed-twin control): owner's yes to a $3 cap.
const PHASE = process.argv.includes("--phase") ? process.argv[process.argv.indexOf("--phase") + 1] : "1";
const CAPS: Record<string, { calls: number; usd: number }> = { "1": { calls: 480, usd: 10 }, "2": { calls: 900, usd: 3 } };
if (!CAPS[PHASE]) throw new Error(`unknown --phase ${PHASE}`);
const MAX_CALLS = CAPS[PHASE].calls;
const MAX_USD = CAPS[PHASE].usd;
const suffix = PHASE === "1" ? "" : `-phase${PHASE}`;
const LEDGER = path.join(ROOT, `packages/kestrel/.data/measure-ledger${suffix}.json`);
const RESULTS = path.join(ROOT, `packages/kestrel/.data/measure-results${suffix}.json`);
// Measurement limits: the plan's, with the input limit lowered from 24k to 20k because our estimate
// (characters / 4) can undercount Solidity and Locksley's context is 32,768.
const LIMITS = { maxCalls: 6, maxCandidates: 5, maxInputTokens: 20_000, maxOutputTokens: 4_000, timeBudgetMs: 150_000, maxSourceChars: 60_000 };

const flag = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const dry = process.argv.includes("--dry");
const runs = Number(flag("--runs") ?? "2");
const only = flag("--only") ? new RegExp(flag("--only")!) : null;
const dataDir = flag("--data");

// ---------- Cases ----------

interface Case {
  set: "fixtures" | "fixed-twin" | "held-out" | "correct" | "realworld";
  name: string;
  source: string;
  /** true: has a known bug; false: should never be reported. */
  bug: boolean;
  bugLines?: number[];
  /** Fixed twins only: the fixture's own condition and ETH. The twin keeps its own Scenario and is checked
   *  against that condition alone, so the control asks "is the fixed bug still there". Phase 1 stripped the
   *  Scenario and guessed the condition, which made bonus-drain's twin look broken (see the report). */
  condition?: Condition;
  scenarioEth?: string;
}

const stripScenario = (source: string) => source.replace(/\ncontract Scenario[\s\S]*$/, "\n");
const dirs = (dir: string) => readdirSync(path.join(ROOT, dir), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const cases: Case[] = [];
for (const name of dirs("fixtures")) {
  cases.push({ set: "fixtures", name, source: stripScenario(read(`fixtures/${name}/Vulnerable.sol`)), bug: true });
  const fixture = JSON.parse(read(`fixtures/${name}/case.json`));
  cases.push({ set: "fixed-twin", name, source: read(`fixtures/${name}/Safe.sol`), bug: false, condition: fixture.condition, scenarioEth: fixture.scenarioEth });
}
for (const name of dirs("fixtures-heldout")) cases.push({ set: "held-out", name, source: stripScenario(read(`fixtures-heldout/${name}/Vulnerable.sol`)), bug: true });
for (const file of readdirSync(path.join(ROOT, "fixtures-correct")).filter((f) => f.endsWith(".sol")).sort()) {
  cases.push({ set: "correct", name: file.replace(/\.sol$/, ""), source: read(`fixtures-correct/${file}`), bug: false });
}
if (dataDir) {
  // The same sample as docs/kestrel-realworld.md (2026-12-07): evenly spaced by file name per category.
  const entries = JSON.parse(readFileSync(path.join(dataDir, "vulnerabilities.json"), "utf8"));
  const QUOTA: Record<string, number> = { reentrancy: 8, access_control: 8, arithmetic: 7, unchecked_low_level_calls: 7 };
  for (const [category, n] of Object.entries(QUOTA)) {
    const list = entries.filter((e: { path: string }) => e.path.startsWith(`dataset/${category}/`)).sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
    for (let i = 0; i < n; i++) {
      const entry = list[Math.floor((i * list.length) / n)];
      cases.push({
        set: "realworld",
        name: `${category}/${entry.name}`,
        source: readFileSync(path.join(dataDir, entry.path), "utf8"),
        bug: true,
        bugLines: entry.vulnerabilities.flatMap((v: { lines: number[] }) => v.lines),
      });
    }
  }
}
const selected = cases.filter((c) => !only || only.test(`${c.set}/${c.name}`));

// ---------- Hard caps across restarts ----------

mkdirSync(path.dirname(LEDGER), { recursive: true });
const ledger: { calls: number; spentUsd: number; log: unknown[] } = !dry && existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, "utf8")) : { calls: 0, spentUsd: 0, log: [] };
const budget = new AiBudget(dry ? 0 : MAX_USD);
budget.spentUsd = ledger.spentUsd;

/** Counts every call against MAX_CALLS and writes the ledger after each one, before anything else happens. */
class CappedWriter implements CandidateWriter {
  readonly model: string;
  private readonly inner: CandidateWriter;
  constructor(inner: CandidateWriter) {
    this.inner = inner;
    this.model = inner.model;
  }
  worstCaseUsd(inputTokens: number, maxOutputTokens: number) {
    return this.inner.worstCaseUsd(inputTokens, maxOutputTokens);
  }
  async write(request: Parameters<CandidateWriter["write"]>[0]) {
    if (ledger.calls >= MAX_CALLS) throw new Error(`call cap of ${MAX_CALLS} reached`);
    ledger.calls++; // counted before the call, so a crash mid-call still counts it
    writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
    const answer = await this.inner.write(request);
    ledger.spentUsd += answer.usage.costUsd;
    // An answer without a code block is kept in part (local, gitignored ledger) so phase 2 can see why:
    // phase 1 had 49 answers under 200 characters and no way to read them.
    const noCode = !/```/.test(answer.text);
    ledger.log.push({ at: new Date().toISOString(), ...answer.usage, chars: answer.text.length, refused: Boolean(answer.refused), ...(noCode ? { head: answer.text.slice(0, 300) } : {}) });
    writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
    return answer;
  }
}

let locksley: LocksleyWriter | null = null;
async function writer(): Promise<CandidateWriter> {
  if (dry) return new ReplayWriter([], "dry");
  if (!locksley) {
    const keyFile = path.join(ROOT, "offrouter-measure.key");
    if (!existsSync(keyFile)) throw new Error("offrouter-measure.key is missing");
    locksley = await LocksleyWriter.create(readFileSync(keyFile, "utf8").trim());
    console.log(`Locksley attested (signer ${locksley.signer}); price $${locksley.prices.inputPerMtok} in / $${locksley.prices.outputPerMtok} out per M tokens`);
  }
  return new CappedWriter(locksley);
}

// ---------- One case ----------

const PLACEHOLDERS = [
  "\ncontract Scenario { function target() public view returns (address) { return address(0); } }\n",
  "\ncontract Scenario { function target() public constant returns (address) { return address(0); } }\n",
];
const firstLine = (error: unknown) => String((error as { shortMessage?: string })?.shortMessage ?? (error as Error)?.message ?? error).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" | ").slice(0, 300);

async function surfaceOf(source: string): Promise<TargetFunction[]> {
  for (const placeholder of PLACEHOLDERS) {
    try {
      return await attackSurface(source + placeholder);
    } catch {
      // try the next placeholder syntax
    }
  }
  return [];
}

interface AiRun {
  run: number;
  found: boolean;
  aiSetup: boolean;
  setupRan: boolean;
  condition?: Condition;
  exploit?: string;
  scenario?: string;
  calls: number;
  candidates: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  reason?: string;
  attempts: { outcome: string; message: string }[];
}
interface Row {
  set: Case["set"];
  name: string;
  bug: boolean;
  bugLines?: number[];
  fixed: { status: "found" | "not-found" | "setup-failed" | "prepare-failed" | "other"; detail: string; tried: number; seconds: number; condition?: Condition; exploit?: string };
  ai: AiRun[];
  aiSkipped?: string;
}

async function measure(c: Case): Promise<Row> {
  const row: Row = { set: c.set, name: c.name, bug: c.bug, bugLines: c.bugLines, fixed: { status: "other", detail: "", tried: 0, seconds: 0 }, ai: [] };
  const started = Date.now();
  let conditions: Condition[] = [];
  let guessed: Condition[] = [];
  let scenarioEth = "10";
  let preparedSource: string | null = null;
  let setupFailed = false;
  let surface: TargetFunction[] = [];

  try {
    const prepared = await prepareScan({ source: c.source, condition: c.condition ?? null, scenarioEth: c.scenarioEth });
    if (c.condition) {
      // Only the fixture's condition, for every setup attempt.
      for (const attempt of [prepared, ...(prepared.fallbacks ?? [])]) {
        attempt.conditions = [c.condition];
        attempt.guessed = [];
      }
    }
    conditions = prepared.conditions;
    guessed = prepared.guessed ?? [];
    scenarioEth = prepared.scenarioEth;
    let result: SearchResult | null = null;
    let lastError = "";
    for (const attempt of [prepared, ...(prepared.fallbacks ?? [])]) {
      try {
        result = await searchExploit({ source: attempt.source, scenarioEth: attempt.scenarioEth, condition: attempt.conditions[0], conditions: attempt.conditions, guessed: attempt.guessed, maxCandidates: 40, timeBudgetMs: 90_000 });
        preparedSource = attempt.source;
        break;
      } catch (error) {
        lastError = firstLine(error);
      }
    }
    if (!result) {
      row.fixed = { status: "setup-failed", detail: lastError, tried: 0, seconds: 0 };
      setupFailed = true;
    } else if (result.found) {
      row.fixed = { status: "found", detail: result.profile ?? "", tried: result.tried, seconds: 0, condition: result.condition, exploit: result.exploitSource };
    } else {
      row.fixed = { status: "not-found", detail: result.reason ?? "", tried: result.tried, seconds: 0 };
      surface = result.surface;
      if (result.reason !== "no candidate made the condition true" && result.reason !== "time budget used up") row.aiSkipped = `fixed search ended with: ${result.reason}`;
    }
  } catch (error) {
    row.fixed = { status: "prepare-failed", detail: firstLine(error), tried: 0, seconds: 0 };
    setupFailed = true;
    try {
      const contracts = await inspectSource(c.source);
      conditions = likelyConditions(null, contracts);
      guessed = conditions;
    } catch (inner) {
      row.aiSkipped = `no conditions: ${firstLine(inner)}`;
    }
  }
  row.fixed.seconds = Math.round((Date.now() - started) / 100) / 10;
  if (row.fixed.status === "found" || row.aiSkipped) return row;

  if (setupFailed) {
    preparedSource = c.source; // the model writes the setup against the contract as sent
    surface = await surfaceOf(c.source);
  }
  if (surface.length === 0) {
    row.aiSkipped = "no state-changing functions found";
    return row;
  }
  for (let run = 1; run <= runs; run++) {
    const runStarted = Date.now();
    let ai: AiStepResult;
    try {
      ai = await runAiStep({ writer: await writer(), budget, limits: LIMITS, preparedSource: preparedSource!, setupFailed, scenarioEth, conditions, guessed, surface, paymentCouldExplain });
    } catch (error) {
      row.aiSkipped = `AI step error: ${firstLine(error)}`;
      break;
    }
    row.ai.push({
      run,
      found: ai.found,
      aiSetup: Boolean(ai.scenarioSource),
      setupRan: ai.setupRan,
      condition: ai.condition,
      exploit: ai.exploitSource,
      scenario: ai.scenarioSource,
      calls: ai.calls,
      candidates: ai.candidates,
      costUsd: ai.usage.costUsd,
      inputTokens: ai.usage.inputTokens,
      outputTokens: ai.usage.outputTokens,
      seconds: Math.round((Date.now() - runStarted) / 100) / 10,
      reason: ai.reason,
      attempts: ai.attempts,
    });
    if (/budget used up|call cap/.test(ai.reason ?? "")) break;
  }
  return row;
}

// ---------- Run ----------

// --fresh starts the results over (the spend ledger is never reset).
const previous: Row[] = existsSync(RESULTS) && !dry && !process.argv.includes("--fresh") ? JSON.parse(readFileSync(RESULTS, "utf8")) : [];
const done = new Set(previous.map((r) => `${r.set}/${r.name}`));
const rows: Row[] = [...previous];
console.log(`${selected.length} cases (${selected.filter((c) => done.has(`${c.set}/${c.name}`)).length} already measured), ${runs} AI runs each; ledger: ${ledger.calls} calls, $${ledger.spentUsd.toFixed(4)} spent of $${dry ? 0 : MAX_USD}`);
for (const c of selected) {
  const key = `${c.set}/${c.name}`;
  if (done.has(key)) continue;
  const row = await measure(c);
  rows.push(row);
  if (!dry) writeFileSync(RESULTS, JSON.stringify(rows, null, 1));
  const ai = row.ai.map((r) => `run${r.run}:${r.found ? (r.aiSetup ? "HIT(ai-setup)" : "HIT") : "miss"} ${r.calls}c $${r.costUsd.toFixed(4)}${r.reason ? ` (${r.reason.slice(0, 80)})` : ""}`).join("  ");
  console.log(`${key}  fixed:${row.fixed.status} ${row.fixed.seconds}s  ${ai || (row.aiSkipped ? `ai skipped: ${row.aiSkipped.slice(0, 120)}` : "")}  | total ${ledger.calls} calls $${ledger.spentUsd.toFixed(4)}`);
  if (!dry && (ledger.calls >= MAX_CALLS || !budget.canSpend(0.0001))) {
    console.log("cap reached, stopping");
    break;
  }
}
console.log(`DONE. ${ledger.calls} calls, $${ledger.spentUsd.toFixed(4)} spent. Results: ${dry ? "(dry, not saved)" : RESULTS}`);

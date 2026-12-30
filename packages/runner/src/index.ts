// checkTask: the whole check for one exploit submission.
// Compile once, run twice on two fresh chains, and only call the condition true when both runs agree.

import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { Abi, Address } from "viem";
import type { Artifact } from "./compile.ts";
import { type Condition, validateCondition } from "@enclaus/core";
import { type CompileOptions, type CompileResult, compile, compileExploits, removeWorkdir } from "./compile.ts";
import { type RunResult, type TargetSpec, executeRun, executeRunMulti, readTargetStorage } from "./execute.ts";

export { EXPLOIT_FLOAT } from "./execute.ts";
export { type Artifact, type CompileOptions, type FlattenResult, STACK_TOO_DEEP, basesFirst, compile, flattenSources, removeWorkdir } from "./compile.ts";
export { type CheckedTree, MAX_LEVELS_UP, SourcePathError, checkSourceTree, checkSingleSource, importPathsOf, resolveImport } from "./source-paths.ts";
export type { RunResult } from "./execute.ts";
export { type ReplaySummary, type RetestInput, type RetestReport, type RetestResult, removedFunctions, retestTask, scenarioTokens, summarizeReplay, summarizeRetest } from "./retest.ts";

export type TaskTarget =
  | { kind: "source"; source: string; scenarioEth: string }
  | { kind: "fork"; rpcUrl: string; blockNumber: bigint; address: Address };

export interface CheckInput {
  target: TaskTarget;
  condition: Condition;
  exploitSource: string;
  /** Scans only (see CompileOptions.viaIrRetry); also lifts the code size limit on the local chain (ChainOptions.noCodeSizeLimit). The arbiter never sets it. */
  viaIrRetry?: boolean;
  /** Scans only: see compileForCheck. The arbiter never sets it. */
  reuseTargetBuild?: boolean;
}

export type Outcome =
  /** Both runs: exploit succeeded and the condition came true. Pay the worker. */
  | "condition-true"
  /** The exploit ran (or reverted) and the condition stayed false. No payment; attempt used. */
  | "condition-false"
  /** The exploit does not compile or has no Exploit contract. Attempt used. */
  | "invalid-exploit"
  /** The task itself is broken (target does not compile, or the condition is already true at the start). */
  | "invalid-task"
  /** The two runs disagreed. Treated as false and flagged for a look. */
  | "inconsistent";

export interface Verdict {
  outcome: Outcome;
  message: string;
  runs: RunResult[];
  exploitSha256: string;
  targetSha256: string;
  durationMs: number;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const NO_OP_EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";

/** abis: every contract the target source defines (file name without .json -> its ABI), for the scan's attack surface. */
type TargetBuild = { ok: true; scenario: Artifact; abis: Record<string, Abi> } | { ok: false; message: string };
/** Target source (+ build options) -> its built Scenario, or why it does not compile. Small and bounded:
 *  a scan uses one target (plus a few fallback setups). Tool failures (timeouts) are never kept. */
const targetBuilds = new Map<string, TargetBuild>();
const MAX_TARGET_BUILDS = 8;

async function targetBuild(source: string, options: CompileOptions): Promise<TargetBuild | "tool"> {
  const key = sha256(`${options.viaIrRetry === true}\n${source}`);
  const known = targetBuilds.get(key);
  if (known) return known;
  const compiled = await compile(source, NO_OP_EXPLOIT, undefined, options);
  const abis = compiled.ok ? await readTargetAbis(compiled.workdir) : null;
  await removeWorkdir(compiled.workdir);
  let build: TargetBuild;
  if (compiled.ok && abis) build = { ok: true, scenario: compiled.scenario!, abis };
  else if (compiled.ok) return "tool";
  else if (compiled.reason === "target") build = { ok: false, message: compiled.message };
  else return "tool";
  if (targetBuilds.size >= MAX_TARGET_BUILDS) targetBuilds.delete(targetBuilds.keys().next().value!);
  targetBuilds.set(key, build);
  return build;
}

/** The ABI of every contract built from src/Target.sol, or null when the output cannot be read. */
async function readTargetAbis(workdir: string): Promise<Record<string, Abi> | null> {
  try {
    const dir = path.join(workdir, "out", "Target.sol");
    const abis: Record<string, Abi> = {};
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".json")) continue;
      abis[file.slice(0, -".json".length)] = JSON.parse(await readFile(path.join(dir, file), "utf8")).abi as Abi;
    }
    return abis;
  } catch {
    return null;
  }
}

/**
 * Scans only: the ABIs of the contracts in a target source, from the same build the checks reuse, so a
 * scan compiles the target once for its attack surface and its checks instead of twice (a big live
 * contract takes tens of seconds per build; chain-scan run 14). Throws "target does not compile" like
 * a separate build would; null when forge itself failed (the caller then builds on its own).
 */
export async function targetAbis(source: string): Promise<Record<string, Abi> | null> {
  const build = await targetBuild(source, { viaIrRetry: true });
  if (build === "tool") return null;
  if (!build.ok) throw new Error(`target does not compile: ${build.message}`);
  return build.abis;
}

/** Exploit source hash -> its build, filled by prebuildExploits. Bounded: one scan's candidates. */
const exploitBuilds = new Map<string, Artifact>();
const MAX_EXPLOIT_BUILDS = 256;

/**
 * Scans only: builds a scan's candidate exploits in one forge run ahead of the checks, so each check
 * with reuseTargetBuild starts from a built exploit instead of running forge again. Every exploit must
 * stand alone. Returns how many were built; 0 when the batch did not build (each is then built when it
 * is checked, as before).
 */
export async function prebuildExploits(sources: string[]): Promise<number> {
  const missing = [...new Set(sources)].filter((source) => !exploitBuilds.has(sha256(source)));
  if (missing.length === 0) return sources.length;
  const built = await compileExploits(missing);
  if (!built) return 0;
  missing.forEach((source, i) => {
    if (exploitBuilds.size >= MAX_EXPLOIT_BUILDS) exploitBuilds.delete(exploitBuilds.keys().next().value!);
    exploitBuilds.set(sha256(source), built[i]);
  });
  return sources.length;
}

/**
 * compile(), but with `reuse` the target is built once per source and only the exploit is built for
 * each check. A big live contract takes tens of seconds to compile, and a scan checks up to 40
 * candidates against the same target. Only for exploits that stand alone (Kestrel's own candidates
 * import nothing and name no target type); an exploit that does not build alone is built with the
 * target as before. Scans only: the arbiter always builds the worker's exploit together with the target.
 */
async function compileForCheck(targetSource: string | undefined, exploitSource: string, options: CompileOptions, reuse: boolean): Promise<CompileResult> {
  if (!reuse || targetSource === undefined) return compile(targetSource, exploitSource, undefined, options);
  const build = await targetBuild(targetSource, options);
  if (build === "tool") return compile(targetSource, exploitSource, undefined, options);
  if (!build.ok) return { ok: false, reason: "target", message: build.message, workdir: "" };
  const prebuilt = exploitBuilds.get(sha256(exploitSource));
  if (prebuilt) return { ok: true, scenario: build.scenario, exploit: prebuilt, workdir: "" };
  const alone = await compile(undefined, exploitSource);
  if (alone.ok) return { ok: true, scenario: build.scenario, exploit: alone.exploit, workdir: alone.workdir };
  await removeWorkdir(alone.workdir);
  return compile(targetSource, exploitSource, undefined, options);
}

/**
 * The first `count` storage words of the target a source task deploys, as 32-byte hex, slot 0 first.
 * Throws when the source does not compile or its Scenario reverts, like a run would.
 */
export async function probeStorage(source: string, scenarioEth: string, count = 16, options: CompileOptions = {}): Promise<`0x${string}`[]> {
  // Scans build the target once (compileForCheck); the probe uses and fills the same build.
  if (options.viaIrRetry === true) {
    const build = await targetBuild(source, options);
    if (build !== "tool") {
      if (!build.ok) throw new Error(build.message);
      return (await readTargetStorage(build.scenario, scenarioEth, count, true)).words;
    }
  }
  const compiled = await compile(source, NO_OP_EXPLOIT, undefined, options);
  try {
    if (!compiled.ok) throw new Error(compiled.message);
    return (await readTargetStorage(compiled.scenario!, scenarioEth, count, options.viaIrRetry === true)).words;
  } finally {
    await removeWorkdir(compiled.workdir);
  }
}

export async function checkTask(input: CheckInput): Promise<Verdict> {
  const started = Date.now();
  validateCondition(input.condition);
  const targetText = input.target.kind === "source" ? input.target.source : `${input.target.address}@${input.target.blockNumber}`;
  const base = { exploitSha256: sha256(input.exploitSource), targetSha256: sha256(targetText), runs: [] as RunResult[] };
  const done = (outcome: Outcome, message: string, runs: RunResult[] = []): Verdict => ({
    ...base,
    outcome,
    message,
    runs,
    durationMs: Date.now() - started,
  });

  const compiled = await compileForCheck(input.target.kind === "source" ? input.target.source : undefined, input.exploitSource, { viaIrRetry: input.viaIrRetry === true }, input.reuseTargetBuild === true);
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") return done("invalid-task", `Target does not compile: ${compiled.message}`);
      if (compiled.reason === "tool") return done("inconsistent", compiled.message);
      return done("invalid-exploit", `Exploit does not compile: ${compiled.message}`);
    }

    const target: TargetSpec =
      input.target.kind === "source"
        ? { kind: "source", scenario: compiled.scenario!, scenarioEth: input.target.scenarioEth, noCodeSizeLimit: input.viaIrRetry === true }
        : input.target;

    const runs: RunResult[] = [];
    for (let i = 0; i < 2; i++) runs.push(await executeRun(target, compiled.exploit, input.condition));

    if (runs.some((run) => !run.validStart)) {
      return done("invalid-task", "The condition is already true before any exploit runs", runs);
    }
    const [first, second] = runs;
    if (first.conditionTrue !== second.conditionTrue || first.exploitStatus !== second.exploitStatus) {
      return done("inconsistent", "The two runs disagree", runs);
    }
    return first.conditionTrue
      ? done("condition-true", "The exploit made the condition true in both runs", runs)
      : done("condition-false", first.exploitStatus === "reverted" ? "The exploit reverted" : "The exploit ran but the condition stayed false", runs);
  } finally {
    await removeWorkdir(compiled.workdir);
  }
}

export interface AnyCheckInput {
  target: TaskTarget;
  conditions: Condition[];
  exploitSource: string;
  /** Scans only (see CompileOptions.viaIrRetry and ChainOptions.noCodeSizeLimit). */
  viaIrRetry?: boolean;
  /** Scans only: see compileForCheck. */
  reuseTargetBuild?: boolean;
}

export interface AnyVerdict {
  outcome: Outcome;
  message: string;
  /** The first condition that came true in both runs (when outcome is condition-true). */
  condition: Condition | null;
  durationMs: number;
}

/**
 * Like checkTask, but for a list of conditions: compiles once, runs the exploit twice, reads every
 * condition around the same transaction, and reports the first one that came true in both runs.
 * Conditions that cannot be read on this target, or that already hold at the start, are skipped.
 * For tools that do not know the exact condition up front (the paid scan API); the arbiter keeps
 * using checkTask with the one sealed condition.
 */
export async function checkTaskAny(input: AnyCheckInput): Promise<AnyVerdict> {
  const started = Date.now();
  const conditions = input.conditions.filter((condition) => {
    try {
      validateCondition(condition);
      return true;
    } catch {
      return false;
    }
  });
  const done = (outcome: Outcome, message: string, condition: Condition | null = null): AnyVerdict => ({ outcome, message, condition, durationMs: Date.now() - started });
  if (conditions.length === 0) return done("invalid-task", "no valid condition to check");
  if (input.target.kind !== "source") return done("invalid-task", "checkTaskAny supports source targets only");

  const compiled = await compileForCheck(input.target.source, input.exploitSource, { viaIrRetry: input.viaIrRetry === true }, input.reuseTargetBuild === true);
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") return done("invalid-task", `Target does not compile: ${compiled.message}`);
      if (compiled.reason === "tool") return done("inconsistent", compiled.message);
      return done("invalid-exploit", `Exploit does not compile: ${compiled.message}`);
    }
    const target: TargetSpec = { kind: "source", scenario: compiled.scenario!, scenarioEth: input.target.scenarioEth, noCodeSizeLimit: input.viaIrRetry === true };
    // Each run has its own fresh chain, so scans (reuseTargetBuild) run the two side by side.
    const [first, second] = input.reuseTargetBuild === true
      ? await Promise.all([executeRunMulti(target, compiled.exploit, conditions), executeRunMulti(target, compiled.exploit, conditions)])
      : [await executeRunMulti(target, compiled.exploit, conditions), await executeRunMulti(target, compiled.exploit, conditions)];
    let anyValid = false;
    for (let i = 0; i < conditions.length; i++) {
      const a = first[i];
      const b = second[i];
      if (!a || !b || !a.validStart || !b.validStart) continue;
      anyValid = true;
      if (a.conditionTrue && b.conditionTrue && a.exploitStatus === b.exploitStatus) {
        return done("condition-true", "The exploit made this condition true in both runs", conditions[i]);
      }
    }
    if (!anyValid) return done("invalid-task", "No condition could be read on this target, or each already held at the start");
    return done("condition-false", "The exploit ran but no condition came true");
  } finally {
    await removeWorkdir(compiled.workdir);
  }
}

// checkTask: the whole check for one exploit submission.
// Compile once, run twice on two fresh chains, and only call the condition true when both runs agree.

import { createHash } from "node:crypto";
import type { Address } from "viem";
import { type Condition, validateCondition } from "@enclaus/core";
import { compile, removeWorkdir } from "./compile.ts";
import { type RunResult, type TargetSpec, executeRun, executeRunMulti } from "./execute.ts";

export { EXPLOIT_FLOAT } from "./execute.ts";
export { type Artifact, type FlattenResult, compile, flattenSources, removeWorkdir } from "./compile.ts";
export { type CheckedTree, MAX_LEVELS_UP, SourcePathError, checkSourceTree, checkSingleSource, importPathsOf, resolveImport } from "./source-paths.ts";
export type { RunResult } from "./execute.ts";

export type TaskTarget =
  | { kind: "source"; source: string; scenarioEth: string }
  | { kind: "fork"; rpcUrl: string; blockNumber: bigint; address: Address };

export interface CheckInput {
  target: TaskTarget;
  condition: Condition;
  exploitSource: string;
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

/** A developer-facing reading of a Verdict, for replaying an exploit against your own (e.g. patched)
 *  source: did the fix hold? `holds` is true (the exploit no longer works), false (it still works), or
 *  null (nothing was proven: the exploit or target was invalid, or the runs disagreed). */
export interface ReplayReport {
  holds: boolean | null;
  headline: string;
  detail: string;
  /** Process exit code for a CLI: 0 holds, 1 still exploitable, 2 invalid input, 3 inconsistent. */
  exitCode: number;
}

export function summarizeReplay(verdict: Verdict): ReplayReport {
  switch (verdict.outcome) {
    case "condition-false":
      return { holds: true, headline: "FIX HOLDS", detail: "The exploit ran and did not make the condition true against this source.", exitCode: 0 };
    case "condition-true":
      return { holds: false, headline: "STILL EXPLOITABLE", detail: "The exploit made the condition true, twice. This source does NOT close it.", exitCode: 1 };
    case "invalid-exploit":
      return { holds: null, headline: "EXPLOIT INVALID", detail: "The exploit has no Exploit contract or does not compile, so nothing was proven.", exitCode: 2 };
    case "invalid-task":
      return { holds: null, headline: "TARGET INVALID", detail: "The target does not compile, or the condition is already true before the exploit runs (nothing to prove).", exitCode: 2 };
    case "inconsistent":
      return { holds: null, headline: "INCONSISTENT", detail: "The two runs disagreed; treat the result as not proven and look closer.", exitCode: 3 };
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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

  const compiled = await compile(input.target.kind === "source" ? input.target.source : undefined, input.exploitSource);
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") return done("invalid-task", `Target does not compile: ${compiled.message}`);
      if (compiled.reason === "tool") return done("inconsistent", compiled.message);
      return done("invalid-exploit", `Exploit does not compile: ${compiled.message}`);
    }

    const target: TargetSpec =
      input.target.kind === "source"
        ? { kind: "source", scenario: compiled.scenario!, scenarioEth: input.target.scenarioEth }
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

  const compiled = await compile(input.target.source, input.exploitSource);
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") return done("invalid-task", `Target does not compile: ${compiled.message}`);
      if (compiled.reason === "tool") return done("inconsistent", compiled.message);
      return done("invalid-exploit", `Exploit does not compile: ${compiled.message}`);
    }
    const target: TargetSpec = { kind: "source", scenario: compiled.scenario!, scenarioEth: input.target.scenarioEth };
    const first = await executeRunMulti(target, compiled.exploit, conditions);
    const second = await executeRunMulti(target, compiled.exploit, conditions);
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

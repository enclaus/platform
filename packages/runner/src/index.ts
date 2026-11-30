// checkTask: the whole check for one exploit submission.
// Compile once, run twice on two fresh chains, and only call the condition true when both runs agree.

import { createHash } from "node:crypto";
import type { Address } from "viem";
import { type Condition, validateCondition } from "@enclaus/core";
import { compile, removeWorkdir } from "./compile.ts";
import { type RunResult, type TargetSpec, executeRun } from "./execute.ts";

export { EXPLOIT_FLOAT } from "./execute.ts";
export { type Artifact, compile, removeWorkdir } from "./compile.ts";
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

// retestTask: does an exploit that worked on the original code still work on the fixed code?
//
// "The exploit no longer works" is weak evidence on its own: renaming a function also stops it, with
// the bug still there. So a retest reports "stopped" only when all of this holds:
//   1. control run: the same exploit still works on the original code,
//   2. every external function of the original's contracts still exists in the fixed code,
//   3. the Scenario that sets the target up is unchanged.
// Otherwise the answer is "not-comparable", with the changes listed.
//
// What it never shows: that the fixed contract still works for normal users, that a slightly changed
// exploit fails too, or that there are no other bugs. Plan: docs/plan-retest.md.

import type { Abi, AbiParameter } from "viem";
import type { Condition } from "@enclaus/core";
import { type Verdict, checkTask, targetAbis } from "./index.ts";

export type RetestResult =
  /** The exploit still makes the condition true on the fixed code. */
  | "still-works"
  /** The exploit no longer works, and nothing else we check explains it. */
  | "stopped"
  /** The exploit did not work, but the code changed in a way that could explain it (see changes). */
  | "not-comparable"
  /** Nothing was shown: a source did not run, or the exploit does not work on the original either. */
  | "not-tested";

export interface RetestInput {
  /** The source the exploit worked on. */
  original: string;
  /** The fixed source, with the same Scenario. */
  fixed: string;
  scenarioEth: string;
  condition: Condition;
  exploitSource: string;
}

export interface RetestReport {
  result: RetestResult;
  message: string;
  /** Changes that could explain why the exploit stopped. Filled for "not-comparable". */
  changes: string[];
  /** The control run on the original, and the run on the fixed source (null when it was not reached). */
  control: Verdict;
  fix: Verdict | null;
}

export async function retestTask(input: RetestInput): Promise<RetestReport> {
  const run = (source: string) =>
    checkTask({ target: { kind: "source", source, scenarioEth: input.scenarioEth }, condition: input.condition, exploitSource: input.exploitSource });

  const control = await run(input.original);
  const report = (result: RetestResult, message: string, fix: Verdict | null = null, changes: string[] = []): RetestReport => ({ result, message, changes, control, fix });
  if (control.outcome !== "condition-true") {
    return report("not-tested", `The exploit does not work on the original source, so there is nothing to retest (${control.message})`);
  }

  const fix = await run(input.fixed);
  switch (fix.outcome) {
    case "condition-true":
      return report("still-works", "The exploit still makes the condition true on the fixed source, twice", fix);
    case "invalid-task":
    case "inconsistent":
      return report("not-tested", `The fixed source could not be tested: ${fix.message}`, fix);
    case "invalid-exploit":
      // It compiled next to the original, so the fixed source no longer has something it uses.
      return report("not-comparable", "The exploit no longer compiles next to the fixed source", fix, [fix.message]);
  }

  const changes = await explainingChanges(input.original, input.fixed);
  if (changes === null) return report("not-tested", "The two sources could not be compared (forge failed)", fix);
  if (changes.length > 0) return report("not-comparable", "The exploit did not work, but the code changed in a way that could explain it", fix, changes);
  return report("stopped", "The exploit works on the original source and no longer works on the fixed one", fix);
}

/** Changes that could stop an exploit without fixing the bug; null when a source could not be built. */
async function explainingChanges(original: string, fixed: string): Promise<string[] | null> {
  const [before, after] = await Promise.all([targetAbis(original), targetAbis(fixed)]);
  if (!before || !after) return null;
  const changes = removedFunctions(before, after);
  if (scenarioTokens(original) !== scenarioTokens(fixed)) changes.push("the Scenario contract is different");
  return changes;
}

/**
 * What callers of the original could use and can no longer use, per contract. Contracts are matched by
 * name, so a renamed contract counts as removed. Added functions are fine. The Scenario is compared
 * as text instead (scenarioTokens).
 */
export function removedFunctions(before: Record<string, Abi>, after: Record<string, Abi>): string[] {
  const removed: string[] = [];
  for (const [name, abi] of Object.entries(before)) {
    if (name === "Scenario") continue;
    if (!after[name]) {
      removed.push(`contract ${name} is gone`);
      continue;
    }
    const left = entryPoints(after[name]);
    for (const [entry, payable] of entryPoints(abi)) {
      if (!left.has(entry)) removed.push(`${name}: ${entry} is gone or has other types`);
      else if (payable && !left.get(entry)) removed.push(`${name}: ${entry} no longer accepts ETH`);
    }
  }
  return removed;
}

/** Every way to call a contract -> whether it accepts ETH. Return types count: a caller decodes them. */
function entryPoints(abi: Abi): Map<string, boolean> {
  const entries = new Map<string, boolean>();
  for (const item of abi) {
    if (item.type === "function") {
      const returns = item.outputs.length > 0 ? ` returns ${types(item.outputs)}` : "";
      entries.set(`${item.name}${types(item.inputs)}${returns}`, item.stateMutability === "payable");
    } else if (item.type === "receive" || item.type === "fallback") {
      entries.set(`${item.type}()`, item.stateMutability === "payable");
    }
  }
  return entries;
}

/** Canonical ABI types: structs are spelled out, so a changed struct is a changed type. */
function types(params: readonly AbiParameter[]): string {
  const one = (param: AbiParameter): string =>
    param.type.startsWith("tuple") && "components" in param ? types(param.components) + param.type.slice("tuple".length) : param.type;
  return `(${params.map(one).join(",")})`;
}

const TOKENS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[\w$]+|[^\s\w$]/g;

/**
 * The Scenario contract as its tokens, without comments and spacing, so reformatting is not a change.
 * Null when the source has none (such a source does not pass checkTask).
 */
export function scenarioTokens(source: string): string | null {
  const tokens = (source.match(TOKENS) ?? []).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  const start = tokens.findIndex((token, i) => token === "contract" && tokens[i + 1] === "Scenario");
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (tokens[i] === "{") depth++;
    else if (tokens[i] === "}" && --depth === 0) return tokens.slice(start, i + 1).join(" ");
  }
  return null;
}

/** A command line reading of a result: headline, detail and process exit code. */
export interface ReplaySummary {
  headline: string;
  detail: string;
  /** 0 only for "stopped". 1 still works, 2 invalid input, 3 the runs disagreed, 4 not proven either way. */
  exitCode: 0 | 1 | 2 | 3 | 4;
}

export function summarizeRetest(report: RetestReport): ReplaySummary {
  switch (report.result) {
    case "stopped":
      return { headline: "EXPLOIT STOPPED", detail: `${report.message}. The functions and the Scenario are unchanged.`, exitCode: 0 };
    case "still-works":
      return { headline: "STILL EXPLOITABLE", detail: `${report.message}.`, exitCode: 1 };
    case "not-comparable":
      return { headline: "NOT COMPARABLE", detail: `${report.message}. This does not show that the bug is gone.`, exitCode: 4 };
    case "not-tested":
      return { headline: "NOT TESTED", detail: report.message, exitCode: (report.fix ?? report.control).outcome === "inconsistent" ? 3 : 2 };
  }
}

/** One source only, no original to compare with: a miss proves nothing about a fix, so it never exits 0. */
export function summarizeReplay(verdict: Verdict): ReplaySummary {
  switch (verdict.outcome) {
    case "condition-true":
      return { headline: "EXPLOIT WORKS", detail: "The exploit made the condition true on this source, twice.", exitCode: 1 };
    case "condition-false":
      return { headline: "EXPLOIT DID NOT WORK HERE", detail: "This does not show that a bug is fixed: a renamed function also stops an exploit. Add --original to retest a fix.", exitCode: 4 };
    case "invalid-exploit":
      return { headline: "EXPLOIT INVALID", detail: "The exploit has no Exploit contract or does not compile, so nothing was shown.", exitCode: 2 };
    case "invalid-task":
      return { headline: "TARGET INVALID", detail: "The target does not compile, or the condition is already true before the exploit runs.", exitCode: 2 };
    case "inconsistent":
      return { headline: "INCONSISTENT", detail: "The two runs disagreed; treat the result as not shown and look closer.", exitCode: 3 };
  }
}

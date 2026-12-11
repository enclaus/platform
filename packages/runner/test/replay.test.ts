// summarizeReplay maps a runner Verdict to a developer-facing "did my fix hold?" reading.
// Pure: no compiling or chains, so these run fast.
import { describe, expect, it } from "vitest";
import { type Verdict, summarizeReplay } from "../src/index.ts";

const verdict = (outcome: Verdict["outcome"]): Verdict => ({
  outcome,
  message: "test",
  runs: [],
  exploitSha256: "a",
  targetSha256: "b",
  durationMs: 1,
});

describe("summarizeReplay", () => {
  it("fix holds when the condition stays false", () => {
    const r = summarizeReplay(verdict("condition-false"));
    expect(r).toMatchObject({ holds: true, headline: "FIX HOLDS", exitCode: 0 });
  });

  it("still exploitable when the condition comes true", () => {
    const r = summarizeReplay(verdict("condition-true"));
    expect(r).toMatchObject({ holds: false, headline: "STILL EXPLOITABLE", exitCode: 1 });
  });

  it("proves nothing (holds null) for invalid exploit, invalid task, or inconsistent runs", () => {
    expect(summarizeReplay(verdict("invalid-exploit"))).toMatchObject({ holds: null, exitCode: 2 });
    expect(summarizeReplay(verdict("invalid-task"))).toMatchObject({ holds: null, exitCode: 2 });
    expect(summarizeReplay(verdict("inconsistent"))).toMatchObject({ holds: null, exitCode: 3 });
  });

  it("gives a distinct exit code per holds state (0 holds, 1 broken, 2 invalid, 3 inconsistent)", () => {
    const codes = (["condition-false", "condition-true", "invalid-exploit", "invalid-task", "inconsistent"] as const).map((o) => summarizeReplay(verdict(o)).exitCode);
    expect(codes).toEqual([0, 1, 2, 2, 3]);
  });
});

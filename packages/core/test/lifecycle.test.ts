import { describe, expect, it } from "vitest";
import { FINAL_STATES, IllegalTransitionError, TASK_STATES, type TaskEvent, type TaskProgress, type TaskState, transition } from "../src/index.ts";

const task = (state: TaskState, attemptsUsed = 0, maxAttempts = 3): TaskProgress => ({ state, attemptsUsed, maxAttempts });
const ALL_EVENTS: TaskEvent[] = ["publish", "request", "decline", "lock", "submit", "conditionTrue", "conditionFalse", "deadlinePassed", "cancel"];
const run = (start: TaskProgress, events: TaskEvent[]) => events.reduce(transition, start);

describe("task lifecycle v2 (lock when a worker claims)", () => {
  it("happy path: publish, request, lock, submit, condition true -> paid", () => {
    expect(run(task("draft"), ["publish", "request", "lock", "submit", "conditionTrue"])).toEqual({ state: "paid", attemptsUsed: 1, maxAttempts: 3 });
  });

  it("a declined request puts the task back on the market, with nothing locked", () => {
    expect(run(task("draft"), ["publish", "request", "decline"]).state).toBe("open");
    expect(() => transition(task("open"), "lock")).toThrow(IllegalTransitionError); // no lock without a worker
  });

  it("the locked worker retries while attempts are left, then the task is exhausted", () => {
    let t = run(task("requested"), ["lock"]);
    for (let i = 0; i < 2; i++) t = run(t, ["submit", "conditionFalse"]);
    expect(t).toEqual({ state: "working", attemptsUsed: 2, maxAttempts: 3 });
    t = run(t, ["submit", "conditionFalse"]);
    expect(t.state).toBe("exhausted");
    expect(() => transition(t, "submit")).toThrow(IllegalTransitionError);
  });

  it("locking a worker resets the attempt count", () => {
    expect(transition(task("requested", 2), "lock").attemptsUsed).toBe(0);
  });

  it("refunds only while money is locked", () => {
    for (const state of ["working", "checking", "exhausted"] as const) expect(transition(task(state), "deadlinePassed").state).toBe("refunded");
    for (const state of ["draft", "open", "requested"] as const) expect(() => transition(task(state), "deadlinePassed")).toThrow(IllegalTransitionError);
  });

  it("can be cancelled only before money is locked", () => {
    for (const state of ["draft", "open", "requested"] as const) expect(transition(task(state), "cancel").state).toBe("cancelled");
    for (const state of ["working", "checking", "exhausted"] as const) expect(() => transition(task(state), "cancel")).toThrow(IllegalTransitionError);
  });

  it("final states accept no event at all", () => {
    for (const state of FINAL_STATES) for (const event of ALL_EVENTS) expect(() => transition(task(state), event)).toThrow(IllegalTransitionError);
  });

  it("can only be paid from checking (a submitted, checked exploit)", () => {
    for (const state of TASK_STATES.filter((s) => s !== "checking")) expect(() => transition(task(state), "conditionTrue")).toThrow(IllegalTransitionError);
  });

  it("rejects a nonsensical attempt limit", () => {
    expect(() => transition(task("working", 0, 0), "submit")).toThrow(RangeError);
  });
});

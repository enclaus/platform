import { describe, expect, it } from "vitest";
import { type FirstLookRules, firstLookEnds, heldBackFrom, utcClock, visibleOpenTasks } from "../lib/first-look";

const requester = "0x1111111111111111111111111111111111111111" as const;
const starter = "0x2222222222222222222222222222222222222222" as const;
const someone = "0x00000000000000000000000000000000000000ee" as const;
const rules: FirstLookRules = {
  token: "0x0000000000000000000000000000000000000abc",
  minTokens: "1000",
  seconds: 1800,
  exempt: [starter.toLowerCase()],
};
const posted = 1_800_000_000;
const task = (over: Partial<{ state: string; requester: string; created_at: number }> = {}) =>
  ({ state: "open", requester, created_at: posted, ...over }) as { state: "open"; requester: string; created_at: number };
const nonHolder = { wallet: someone, holder: false };
const holder = { wallet: someone, holder: true };

describe("first look", () => {
  it("is off without rules: everyone sees every task", () => {
    expect(firstLookEnds(task(), null)).toBeNull();
    expect(heldBackFrom(task(), null, { wallet: null, holder: false }, posted)).toBe(false);
  });
  it("holds a new task back from non-holders and signed-out visitors for the window", () => {
    expect(heldBackFrom(task(), rules, nonHolder, posted + 1799)).toBe(true);
    expect(heldBackFrom(task(), rules, { wallet: null, holder: false }, posted)).toBe(true);
  });
  it("opens to everyone when the window ends", () => {
    expect(heldBackFrom(task(), rules, nonHolder, posted + 1800)).toBe(false);
  });
  it("never holds a task back from a holder or its own requester", () => {
    expect(heldBackFrom(task(), rules, holder, posted)).toBe(false);
    expect(heldBackFrom(task(), rules, { wallet: requester, holder: false }, posted)).toBe(false);
  });
  it("exempts starter tasks", () => {
    expect(heldBackFrom(task({ requester: starter }), rules, nonHolder, posted)).toBe(false);
    expect(firstLookEnds(task({ requester: starter.toUpperCase().replace("0X", "0x") }), rules)).toBeNull();
  });
  it("applies to open tasks only", () => {
    expect(heldBackFrom(task({ state: "requested" }), rules, nonHolder, posted)).toBe(false);
  });
  it("filters a list and marks first-look tasks for holders", () => {
    const old = task({ created_at: posted - 3600 });
    const fresh = task();
    expect(visibleOpenTasks([fresh, old], rules, nonHolder, posted + 60).map((row) => row.task)).toEqual([old]);
    expect(visibleOpenTasks([fresh, old], rules, holder, posted + 60).map((row) => row.firstLookUntil)).toEqual([posted + 1800, null]);
  });
  it("prints the opening time in UTC", () => {
    expect(utcClock(posted + 1800)).toBe("08:30 UTC");
  });
});

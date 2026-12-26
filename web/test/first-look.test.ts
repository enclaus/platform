import { beforeEach, describe, expect, it, vi } from "vitest";

// The only chain read behind first look. Counted here: polling the open list must not touch the chain for nothing.
const { tokenFacts } = vi.hoisted(() => ({ tokenFacts: vi.fn() }));
vi.mock("../lib/access", () => ({ tokenFacts }));

import { type FirstLookRules, firstLookEnds, firstLookViewer, heldBackFrom, utcClock, visibleOpenTasks } from "../lib/first-look";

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

describe("first look: when the chain is read", () => {
  const facts = (whole: bigint) => ({ symbol: "ENCLAUS", decimals: 18, balance: whole * 10n ** 18n });
  // Balances are cached per wallet, so every test uses its own.
  let count = 0;
  const wallet = () => `0x${(++count).toString(16).padStart(40, "a")}` as const;
  beforeEach(() => {
    tokenFacts.mockReset();
    tokenFacts.mockResolvedValue(facts(5000n));
  });

  it("does not read it when nothing is held back from this wallet", async () => {
    const own = wallet();
    const lists = [
      [],
      [task({ created_at: posted - 1800 })], // window over
      [task({ requester: starter })], // exempt
      [task({ state: "requested" })],
      [task({ requester: own })], // its own task
    ];
    for (const list of lists) expect(await firstLookViewer(own, rules, list, posted)).toEqual({ wallet: own, holder: false });
    expect(tokenFacts).not.toHaveBeenCalled();
  });
  it("does not read it for signed-out visitors or with first look off", async () => {
    await firstLookViewer(null, rules, [task()], posted);
    await firstLookViewer(wallet(), null, [task()], posted);
    expect(tokenFacts).not.toHaveBeenCalled();
  });
  it("reads it once for a held-back task, then uses the cache", async () => {
    const own = wallet();
    const list = [task({ created_at: posted - 3600 }), task()];
    for (let poll = 0; poll < 5; poll++) expect((await firstLookViewer(own, rules, list, posted + poll)).holder).toBe(true);
    expect(tokenFacts).toHaveBeenCalledTimes(1);
  });
  it("keeps a held-back task hidden from a wallet under the minimum, or when the chain cannot be read", async () => {
    tokenFacts.mockResolvedValueOnce(facts(999n));
    expect((await firstLookViewer(wallet(), rules, [task()], posted)).holder).toBe(false);
    tokenFacts.mockResolvedValueOnce(null);
    expect((await firstLookViewer(wallet(), rules, [task()], posted)).holder).toBe(false);
  });
});

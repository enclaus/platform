// The two hour hold rule: finding the window start block, sampling a wallet's balance over the window, and the
// decision on the lowest sample. The chain is replayed from a function, so the winner of holder contest 1
// (bought minutes before submitting, sold minutes after) is a test case.
import { describe, expect, it } from "vitest";
import { recentBlockBefore } from "../lib/chain-block.ts";
import { decideHoldGate } from "../lib/contest-gate.ts";
import { HOLD_SAMPLES, type HoldChain, readHoldingProfile, windowStartBlock } from "../lib/hold-history.ts";

const BASE = 1_790_000_000n;
const HEAD = 1_000_000n;
const WINDOW = 7200; // seconds
const TOKEN = "0x00000000000000000000000000000000000000aa" as const;
const WALLET = "0x00000000000000000000000000000000000000bb" as const;
const MIN = 1_000_000n * 10n ** 18n;

/** Steady chain: 10 blocks a second. */
const steady = (n: bigint) => BASE + n / 10n;
/** Uneven chain: 5 blocks a second up to block 900,000, then 20 a second. */
const uneven = (n: bigint) => (n <= 900_000n ? BASE + n / 5n : BASE + 180_000n + (n - 900_000n) / 20n);

function fakeChain(timestamp: (n: bigint) => bigint, balanceAt: (block: bigint) => bigint) {
  const calls = { getBlock: 0, balanceOf: 0 };
  const chain: HoldChain = {
    async getBlock(args) {
      calls.getBlock++;
      const number = args?.blockNumber ?? HEAD;
      return { number, timestamp: timestamp(number) };
    },
    async balanceOf(_token, _holder, block) {
      calls.balanceOf++;
      return balanceAt(block);
    },
  };
  return { chain, calls };
}

describe("recentBlockBefore", () => {
  it("returns the last block before the time, on a steady and on an uneven chain", async () => {
    for (const timestamp of [steady, uneven]) {
      const { chain } = fakeChain(timestamp, () => 0n);
      for (const seconds of [100n, 3_000n, 7_200n, 20_000n, 60_000n]) {
        const target = timestamp(HEAD) - seconds;
        const block = await recentBlockBefore(chain, Number(target));
        expect(timestamp(block) < target).toBe(true);
        expect(timestamp(block + 1n) >= target).toBe(true);
      }
    }
  });

  it("refuses a time in the future and a time before the chain began", async () => {
    const { chain } = fakeChain(steady, () => 0n);
    await expect(recentBlockBefore(chain, Number(steady(HEAD)) + 10)).rejects.toThrow(/not reached/);
    await expect(recentBlockBefore(chain, Number(BASE) - 10)).rejects.toThrow(/before the chain started/);
  });
});

describe("windowStartBlock", () => {
  const end = { number: HEAD, timestamp: steady(HEAD) };

  it("lands within ten minutes before the window start with only a few reads on a steady chain", async () => {
    const { chain, calls } = fakeChain(steady, () => 0n);
    const block = await windowStartBlock(chain, end, WINDOW);
    const target = end.timestamp - BigInt(WINDOW);
    expect(steady(block) <= target && steady(block) >= target - 600n).toBe(true);
    expect(calls.getBlock).toBeLessThanOrEqual(3);
  });

  it("still finds the right block when the block rate changed inside the window", async () => {
    const { chain, calls } = fakeChain(uneven, () => 0n);
    const unevenEnd = { number: HEAD, timestamp: uneven(HEAD) };
    const block = await windowStartBlock(chain, unevenEnd, WINDOW);
    const target = unevenEnd.timestamp - BigInt(WINDOW);
    expect(uneven(block) <= target && uneven(block) >= target - 600n).toBe(true);
    expect(calls.getBlock).toBeLessThan(45);
  });
});

describe("readHoldingProfile", () => {
  const startOfWindow = HEAD - BigInt(WINDOW) * 10n;
  const one = MIN + 8_363_851n * 10n ** 15n; // 1,008,363.851, what the first winner held

  it("samples the start, the points in between and the end, and reports the lowest", async () => {
    const { chain, calls } = fakeChain(steady, () => MIN);
    const holding = await readHoldingProfile(chain, TOKEN, WALLET, WINDOW);
    expect(holding.balances).toHaveLength(HOLD_SAMPLES + 1);
    expect(calls.balanceOf).toBe(HOLD_SAMPLES + 1);
    expect(holding.endBlock).toBe(HEAD);
    expect(holding.balances.every((balance) => balance === MIN)).toBe(true);
    expect(holding.lowest).toBe(MIN);
  });

  it("a long holder passes: the same balance across the whole window", async () => {
    const { chain } = fakeChain(steady, () => one);
    expect((await readHoldingProfile(chain, TOKEN, WALLET, WINDOW)).lowest >= MIN).toBe(true);
  });

  it("the flipper fails: bought about 8 minutes before the end, nothing before", async () => {
    const boughtAt = HEAD - 4_800n; // 480 s before the end at 10 blocks a second
    const { chain } = fakeChain(steady, (block) => (block >= boughtAt ? one : 0n));
    const holding = await readHoldingProfile(chain, TOKEN, WALLET, WINDOW);
    expect(holding.lowest).toBe(0n);
    expect(holding.balances.at(-1)).toBe(one); // it does hold at the moment of submitting
    expect(holding.balances.slice(0, -1).every((balance) => balance === 0n)).toBe(true);
  });

  it("a wallet that held but dipped below the minimum for a stretch that covers a sample fails", async () => {
    const dipFrom = startOfWindow + (HEAD - startOfWindow) / 2n - 2_000n;
    const dipTo = dipFrom + 4_000n;
    const { chain } = fakeChain(steady, (block) => (block >= dipFrom && block <= dipTo ? MIN / 2n : MIN));
    expect((await readHoldingProfile(chain, TOKEN, WALLET, WINDOW)).lowest < MIN).toBe(true);
  });

  it("reads the window that ends at a given block, not the latest", async () => {
    const wonAt = HEAD - 30_000n;
    const { chain } = fakeChain(steady, (block) => (block > wonAt - 4_000n ? one : 0n));
    const holding = await readHoldingProfile(chain, TOKEN, WALLET, WINDOW, wonAt);
    expect(holding.endBlock).toBe(wonAt);
    expect(holding.lowest).toBe(0n);
  });

  it("lets a read failure through, so the gate can answer 503", async () => {
    const { chain } = fakeChain(steady, () => MIN);
    chain.balanceOf = async () => {
      throw new Error("rpc down");
    };
    await expect(readHoldingProfile(chain, TOKEN, WALLET, WINDOW)).rejects.toThrow(/rpc down/);
  });
});

describe("decideHoldGate", () => {
  const facts = { symbol: "ENC", decimals: 18, balance: 5n * MIN };
  const url = "https://example.com/buy";

  it("passes when the lowest sample is at or above the minimum", () => {
    expect(decideHoldGate("1000000", facts, { lowest: MIN }, 2)).toEqual({ ok: true });
    expect(decideHoldGate("1000000", facts, { lowest: 3n * MIN }, 2)).toEqual({ ok: true });
  });

  it("refuses below the minimum with the lowest balance, the hours and the buy link", () => {
    const decision = decideHoldGate("1000000", facts, { lowest: 0n }, 2, url);
    expect(decision).toMatchObject({ ok: false, status: 403 });
    const message = decision.ok === false ? decision.message : "";
    expect(message).toContain("for 2 hours");
    expect(message).toContain("(lowest 0)");
    expect(message.endsWith(`Get ENC: ${url}`)).toBe(true);
    expect(decideHoldGate("1000000", facts, { lowest: MIN - 1n }, 2)).toMatchObject({ ok: false, status: 403 });
  });

  it("answers 503, not 403, when the history could not be read", () => {
    const decision = decideHoldGate("1000000", facts, null, 2, url);
    expect(decision).toMatchObject({ ok: false, status: 503 });
    expect(decision.ok === false && decision.message).toContain("nothing was used");
    expect(decision.ok === false && decision.message).not.toContain(url);
  });
});

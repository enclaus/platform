// Steer Kestrel: week math, the count, the block finder, and the cron step on Node's SQLite with the real
// migration (same tiny D1 adapter as db.test.ts).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { lastBlockBefore } from "../lib/chain-block.ts";
import type { Db } from "../lib/db.ts";
import { BALLOT, WEEK_SECONDS, ballotFor, castVote, countClosedWeeks, countVotes, myVote, parseStart, pastWinners, voterCount, weekLabel, weekStart } from "../lib/kestrel-vote.ts";

function d1(sqlite: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values.map((v) => (v === undefined ? null : v));
          return statement;
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...(params as never[])) as T) ?? null;
        },
        async all<T>() {
          return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] };
        },
        async run() {
          return { meta: { changes: Number(sqlite.prepare(sql).run(...(params as never[])).changes) } };
        },
      };
      return statement;
    },
  } as Db;
}

const MONDAY = Date.parse("2027-01-04T00:00:00Z") / 1000; // a Monday
const alice = "0x1111111111111111111111111111111111111111";
const bob = "0x2222222222222222222222222222222222222222";
const carol = "0x3333333333333333333333333333333333333333";
const token = "0x0000000000000000000000000000000000000abc";
const env = { TOKEN_ADDRESS: token, STEER_START: "2027-01-04", CHAIN_RPC_URL: "" };

describe("weeks", () => {
  it("starts on Monday 00:00 UTC", () => {
    expect(weekStart(MONDAY)).toBe(MONDAY);
    expect(weekStart(MONDAY + WEEK_SECONDS - 1)).toBe(MONDAY);
    expect(weekStart(MONDAY - 1)).toBe(MONDAY - WEEK_SECONDS);
    expect(weekLabel(MONDAY)).toBe("2027-01-04");
  });
  it("accepts only a Monday as the start", () => {
    expect(parseStart("2027-01-04")).toBe(MONDAY);
    expect(parseStart("2027-01-05")).toBeNull();
    expect(parseStart("")).toBeNull();
  });
});

describe("countVotes", () => {
  const vote = (wallet: string, choice: string, at: number) => ({ wallet, choice, updated_at: at });
  it("weighs each wallet by its balance at close", () => {
    const balances = new Map([[alice, 5n], [bob, 3n], [carol, 1n]]);
    const result = countVotes([vote(alice, "a", 1), vote(bob, "b", 2), vote(carol, "b", 3)], balances);
    expect(result.winner).toBe("a");
    expect(result.tallies).toEqual([{ choice: "a", weight: 5n, voters: 1 }, { choice: "b", weight: 4n, voters: 2 }]);
  });
  it("counts a wallet with nothing at close as zero", () => {
    expect(countVotes([vote(alice, "a", 1)], new Map()).winner).toBeNull();
  });
  it("breaks a tie for the class that reached its total first", () => {
    const balances = new Map([[alice, 2n], [bob, 2n]]);
    expect(countVotes([vote(alice, "a", 20), vote(bob, "b", 10)], balances).winner).toBe("b");
  });
});

describe("lastBlockBefore", () => {
  // A fake chain: block n has timestamp 1000 + 2n.
  const chain = { async getBlock(args?: { blockNumber?: bigint }) { const n = args?.blockNumber ?? 500n; return { number: n, timestamp: 1000n + 2n * n }; } };
  it("finds the last block strictly before the time", async () => {
    expect(await lastBlockBefore(chain, 1100)).toBe(49n); // block 50 is at 1100
    expect(await lastBlockBefore(chain, 1101)).toBe(50n);
  });
  it("refuses a time the chain has not reached", async () => {
    await expect(lastBlockBefore(chain, 5000)).rejects.toThrow("not reached");
  });
});

describe("storage and the weekly count", () => {
  let db: Db;
  beforeEach(() => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(readFileSync(new URL("../migrations/0007_kestrel_votes.sql", import.meta.url), "utf8"));
    db = d1(sqlite);
  });

  it("keeps one vote per wallet per week, the last one", async () => {
    await castVote(db, MONDAY, alice, "oracle-manipulation", MONDAY + 1);
    await castVote(db, MONDAY, alice, "signature-replay", MONDAY + 2);
    expect(await myVote(db, MONDAY, alice)).toBe("signature-replay");
    expect(await voterCount(db, MONDAY)).toBe(1);
  });

  it("is off without both settings", async () => {
    expect(await countClosedWeeks({ TOKEN_ADDRESS: token }, db, MONDAY + 2 * WEEK_SECONDS)).toBe("off");
  });

  it("counts a closed week once, at the close block, and removes the winner from the ballot", async () => {
    await castVote(db, MONDAY, alice, "oracle-manipulation", MONDAY + 1);
    await castVote(db, MONDAY, bob, "signature-replay", MONDAY + 2);
    const reads: string[] = [];
    const chain = {
      async closeBlock(closeTime: number) { reads.push(`block<${closeTime}`); return 777n; },
      // Bob moved his tokens to Alice before the close: only Alice holds them at block 777.
      async balanceAt(_token: string, wallet: string, block: bigint) { reads.push(`${wallet}@${block}`); return wallet === alice ? 10n : 0n; },
    };
    expect(await countClosedWeeks(env, db, MONDAY + 3, chain)).toBe("no closed week yet");
    expect(await countClosedWeeks(env, db, MONDAY + WEEK_SECONDS + 60, chain)).toBe("2027-01-04: oracle-manipulation");
    expect(reads[0]).toBe(`block<${MONDAY + WEEK_SECONDS}`);
    expect(await countClosedWeeks(env, db, MONDAY + WEEK_SECONDS + 400, chain)).toBe("up to date");
    expect(await pastWinners(db)).toEqual(["oracle-manipulation"]);
    expect(ballotFor(await pastWinners(db)).map((item) => item.id)).not.toContain("oracle-manipulation");
    expect(ballotFor([])).toHaveLength(BALLOT.length);
  });

  it("writes a week with no votes without reading the chain", async () => {
    const chain = { async closeBlock(): Promise<bigint> { throw new Error("should not read"); }, async balanceAt(): Promise<bigint> { throw new Error("should not read"); } };
    expect(await countClosedWeeks(env, db, MONDAY + WEEK_SECONDS + 60, chain)).toBe("2027-01-04: no winner");
  });
});

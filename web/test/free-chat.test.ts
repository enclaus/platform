// Free private chat: what the proxy lets through, the three daily counters (wallet, network, shared budget),
// and giving a call back when OffRouter did not answer.
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import {
  FREE_MAX_TOKENS,
  FREE_PER_IP_PER_DAY,
  FREE_PER_WALLET_PER_DAY,
  FreeChatError,
  dailyBudgetUsd,
  forwardableRequestHeaders,
  forwardableResponseHeaders,
  freeUsage,
  globalCallCap,
  refuseBody,
  releaseFreeCall,
  takeFreeCall,
} from "../lib/free-chat.ts";
import { migratedDatabase } from "./migrated-db.ts";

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
  };
}

const alice = "0xAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaa";
const bob = "0xBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbb";
const NOW = 1_800_000_000;
let db: Db;

beforeEach(() => {
  db = d1(migratedDatabase());
});

describe("refuseBody", () => {
  it("accepts a Locksley request within the answer limit", () => {
    expect(refuseBody({ model: "locksley-27b", max_tokens: 4096, stream: true, messages: [] })).toBeNull();
    expect(refuseBody({ model: "locksley-27b", max_tokens: 1 })).toBeNull();
  });

  it("refuses other models, a missing or oversized max_tokens, tools and logprobs", () => {
    expect(refuseBody({ model: "kimi-k3.1-pro", max_tokens: 100 })).toMatch(/Locksley only/);
    expect(refuseBody({ max_tokens: 100 })).toMatch(/Locksley only/);
    expect(refuseBody({ model: "locksley-27b" })).toMatch(/at most/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: FREE_MAX_TOKENS + 1 })).toMatch(/at most/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: 0 })).toMatch(/at most/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: 10.5 })).toMatch(/at most/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: "100" })).toMatch(/at most/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: 100, tools: [] })).toMatch(/plain messages/);
    expect(refuseBody({ model: "locksley-27b", max_tokens: 100, logprobs: true })).toMatch(/plain messages/);
    expect(refuseBody(null)).toMatch(/JSON/);
    expect(refuseBody("text")).toMatch(/JSON/);
  });
});

describe("budget", () => {
  it("reads the daily budget and falls back to $3 for anything unusable", () => {
    expect(dailyBudgetUsd("5")).toBe(5);
    expect(dailyBudgetUsd("0.5")).toBe(0.5);
    for (const bad of ["", "abc", "0", "-2", "NaN"]) expect(dailyBudgetUsd(bad), bad).toBe(3);
  });

  it("turns the budget into whole calls at the worst-case price, never below one", () => {
    expect(globalCallCap(3)).toBe(150);
    expect(globalCallCap(0.001)).toBe(1);
  });
});

describe("headers", () => {
  it("passes only the E2EE headers, the content type and accept to OffRouter, never a cookie or authorization", () => {
    const out = forwardableRequestHeaders(
      new Headers({ cookie: "session=secret", authorization: "Bearer mine", "x-e2ee-version": "3", "x-e2ee-encap": "abc", "x-model-pub-key": "def", "content-type": "application/json", accept: "text/event-stream", "cf-connecting-ip": "1.2.3.4" }),
    );
    expect(Object.keys(out).sort()).toEqual(["accept", "content-type", "x-e2ee-encap", "x-e2ee-version", "x-model-pub-key"]);
  });

  it("hands back only the E2EE markers and the content type, with no caching", () => {
    const out = forwardableResponseHeaders(new Headers({ "x-e2ee-applied": "true", "x-e2ee-version": "3", "content-type": "text/event-stream", "set-cookie": "a=b", "x-request-id": "r1" }));
    expect(out.get("x-e2ee-applied")).toBe("true");
    expect(out.get("content-type")).toBe("text/event-stream");
    expect(out.get("cache-control")).toBe("no-store");
    expect(out.get("set-cookie")).toBeNull();
    expect(out.get("x-request-id")).toBeNull();
  });
});

describe("takeFreeCall", () => {
  it("lets a wallet send five a day, then says so, and counts wallets separately", async () => {
    for (let i = 0; i < FREE_PER_WALLET_PER_DAY; i++) await takeFreeCall(db, alice, `10.0.0.${i}`, 3, NOW);
    await expect(takeFreeCall(db, alice, "10.0.0.99", 3, NOW)).rejects.toThrow(/5 free messages/);
    await expect(takeFreeCall(db, bob, "10.0.1.1", 3, NOW)).resolves.toBeUndefined();
    expect(await freeUsage(db, alice, 3, NOW)).toMatchObject({ used: 5, left: 0, budgetExhausted: false });
    expect(await freeUsage(db, bob, 3, NOW)).toMatchObject({ used: 1, left: 4 });
  });

  it("counts wallet addresses case-insensitively", async () => {
    await takeFreeCall(db, alice, "1.1.1.1", 3, NOW);
    expect((await freeUsage(db, alice.toLowerCase(), 3, NOW)).used).toBe(1);
  });

  it("gives the wallet its messages back after 24 hours", async () => {
    for (let i = 0; i < FREE_PER_WALLET_PER_DAY; i++) await takeFreeCall(db, alice, `10.0.0.${i}`, 3, NOW);
    await expect(takeFreeCall(db, alice, "10.0.0.50", 3, NOW + 86_400 + 1)).resolves.toBeUndefined();
  });

  it("stops one network at ten a day even across wallets", async () => {
    for (let i = 0; i < FREE_PER_IP_PER_DAY; i++) await takeFreeCall(db, `0x${String(i).padStart(40, "0")}`, "9.9.9.9", 3, NOW);
    await expect(takeFreeCall(db, bob, "9.9.9.9", 3, NOW)).rejects.toThrow(/this network/);
  });

  it("stops everyone when the shared budget is spent, and says which limit it was", async () => {
    const cap = globalCallCap(0.05); // 2 calls
    expect(cap).toBe(2);
    await takeFreeCall(db, alice, "1.1.1.1", 0.05, NOW);
    await takeFreeCall(db, bob, "2.2.2.2", 0.05, NOW);
    const error = await takeFreeCall(db, "0xCCccCCccCCccCCccCCccCCccCCccCCccCCccCCcc", "3.3.3.3", 0.05, NOW).catch((e) => e);
    expect(error).toBeInstanceOf(FreeChatError);
    expect(error.status).toBe(429);
    expect(error.message).toMatch(/everyone/);
    expect((await freeUsage(db, alice, 0.05, NOW)).budgetExhausted).toBe(true);
  });

  it("does not record anything when a limit refuses the call", async () => {
    for (let i = 0; i < FREE_PER_WALLET_PER_DAY; i++) await takeFreeCall(db, alice, `10.0.0.${i}`, 3, NOW);
    await takeFreeCall(db, alice, "10.0.9.9", 3, NOW).catch(() => undefined);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'chat-free-all'").first<{ n: number }>())?.n).toBe(5);
  });
});

describe("releaseFreeCall", () => {
  it("gives back one wallet, network and shared slot when OffRouter did not answer", async () => {
    await takeFreeCall(db, alice, "1.1.1.1", 3, NOW);
    await takeFreeCall(db, alice, "1.1.1.1", 3, NOW + 1);
    await releaseFreeCall(db, alice, "1.1.1.1", NOW + 1);
    expect((await freeUsage(db, alice, 3, NOW + 2)).used).toBe(1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'chat-free-all'").first<{ n: number }>())?.n).toBe(1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'chat-free-ip'").first<{ n: number }>())?.n).toBe(1);
  });

  it("does nothing when there is nothing to give back", async () => {
    await expect(releaseFreeCall(db, alice, "1.1.1.1", NOW)).resolves.toBeUndefined();
  });
});

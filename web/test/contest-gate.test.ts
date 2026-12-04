// Holder-only contests: the posted minimum is validated, the gate decides on balance, a failure to verify
// is never reported as "you do not hold", and the minimum is stored with the task and shown in its public form.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publicTask } from "../lib/api.ts";
import { assertHolderAccess, decideHolderGate, parseHolderMin } from "../lib/contest-gate.ts";
import { type Db, createTask, getTask } from "../lib/db.ts";
import { tokenBuyUrl } from "../lib/token.ts";
import { migratedDatabase } from "./migrated-db.ts";

const facts = (whole: bigint, decimals = 18) => ({ symbol: "ENC", decimals, balance: whole * 10n ** BigInt(decimals) });

describe("parseHolderMin", () => {
  it("leaves a missing minimum alone and accepts plain decimals", () => {
    expect(parseHolderMin(undefined)).toBeUndefined();
    expect(parseHolderMin(null)).toBeUndefined();
    expect(parseHolderMin("1000000")).toBe("1000000");
    expect(parseHolderMin("2500.5")).toBe("2500.5");
  });

  it("refuses numbers, zero, negatives, exponents, spaces and too many decimals", () => {
    for (const bad of [1000000, 0, "0", "0.0", "-5", "1e6", " 10", "10 ", "1,000", "", "abc", "1.0000000000000000001"]) {
      expect(() => parseHolderMin(bad), String(bad)).toThrow();
    }
  });
});

describe("decideHolderGate", () => {
  it("lets everyone in when the contest has no minimum, without needing the token", () => {
    expect(decideHolderGate(null, false, null)).toEqual({ ok: true });
    expect(decideHolderGate(null, true, facts(0n))).toEqual({ ok: true });
  });

  it("lets a holder in at or above the minimum, not below", () => {
    expect(decideHolderGate("1000", true, facts(1000n))).toEqual({ ok: true });
    expect(decideHolderGate("1000", true, facts(5000n))).toEqual({ ok: true });
    const below = decideHolderGate("1000", true, facts(999n));
    expect(below).toMatchObject({ ok: false, status: 403 });
    expect(below.ok === false && below.message).toMatch(/hold at least 1000 ENC.*holds 999/);
  });

  it("counts fractional minimums and other decimals correctly", () => {
    expect(decideHolderGate("2500.5", true, facts(2500n))).toMatchObject({ ok: false, status: 403 });
    expect(decideHolderGate("2500.5", true, { symbol: "ENC", decimals: 6, balance: 2_500_500_000n })).toEqual({ ok: true });
    expect(decideHolderGate("2500.5", true, { symbol: "ENC", decimals: 6, balance: 2_500_499_999n })).toMatchObject({ ok: false, status: 403 });
  });

  it("answers 503, not 403, when the balance cannot be read or the token is not set up", () => {
    expect(decideHolderGate("1000", true, null)).toMatchObject({ ok: false, status: 503 });
    expect(decideHolderGate("1000", false, null)).toMatchObject({ ok: false, status: 503 });
    expect(decideHolderGate("1000", false, facts(10_000n))).toMatchObject({ ok: false, status: 503 });
  });

  it("does not leak a read failure as a missing balance in the message", () => {
    const decision = decideHolderGate("1000", true, null);
    expect(decision.ok === false && decision.message).not.toMatch(/holds/);
    expect(decision.ok === false && decision.message).toMatch(/nothing was used/);
  });
});

describe("buy link", () => {
  const url = "https://example.com/buy/enclaus";
  const refused = (buyUrl: string | null) => decideHolderGate("1000", true, facts(1n), buyUrl);

  it("adds the link to the refusal when one is set, and nothing when it is not", () => {
    const withLink = refused(url);
    const message = withLink.ok === false ? withLink.message : "";
    expect(message).toContain(`Reading the code is open to everyone. Get ENC: ${url}`);
    expect(message.endsWith(url)).toBe(true);
    const without = refused(null);
    expect(without.ok === false && without.message).not.toContain("Get ENC");
  });

  it("leaves holders, and the 503 cases, without any link", () => {
    expect(decideHolderGate("1000", true, facts(1000n), url)).toEqual({ ok: true });
    const unreadable = decideHolderGate("1000", true, null, url);
    expect(unreadable.ok === false && unreadable.message).not.toContain("example.com");
  });

  describe("tokenBuyUrl", () => {
    const saved = process.env.TOKEN_BUY_URL;
    afterEach(() => {
      if (saved === undefined) delete process.env.TOKEN_BUY_URL;
      else process.env.TOKEN_BUY_URL = saved;
    });

    it("is null while unset or blank", () => {
      delete process.env.TOKEN_BUY_URL;
      expect(tokenBuyUrl()).toBeNull();
      process.env.TOKEN_BUY_URL = "   ";
      expect(tokenBuyUrl()).toBeNull();
    });

    it("accepts an https address and refuses everything else", () => {
      process.env.TOKEN_BUY_URL = url;
      expect(tokenBuyUrl()).toBe(url);
      for (const bad of ["http://example.com/buy", "javascript:alert(1)", "ftp://example.com", "example.com/buy", "not a url", "data:text/html,hi"]) {
        process.env.TOKEN_BUY_URL = bad;
        expect(tokenBuyUrl(), bad).toBeNull();
      }
    });
  });
});

describe("assertHolderAccess", () => {
  it("returns at once for a contest without a minimum, without touching the chain", async () => {
    await expect(assertHolderAccess(null, "0x2222222222222222222222222222222222222222")).resolves.toBeUndefined();
  });
});

function d1(sqlite: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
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

describe("holder minimum on the task", () => {
  let db: Db;
  const base = { requester: "0x1111111111111111111111111111111111111111", bountyUsdg: "5", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "holder contest", deadlineHours: 72 };
  beforeEach(() => {
    db = d1(migratedDatabase());
  });

  it("is stored with a contest and shown in its public form", async () => {
    await createTask(db, { ...base, id: "00000000000000a1", kind: "contest", holderMin: "1000000" });
    const row = (await getTask(db, "00000000000000a1"))!;
    expect(row.holder_min).toBe("1000000");
    expect(publicTask(row).holderMin).toBe("1000000");
  });

  it("is empty for a contest posted without one, and for an exclusive task", async () => {
    await createTask(db, { ...base, id: "00000000000000a2", kind: "contest" });
    await createTask(db, { ...base, id: "00000000000000a3" });
    expect((await getTask(db, "00000000000000a2"))!.holder_min).toBeNull();
    expect(publicTask((await getTask(db, "00000000000000a3"))!).holderMin).toBeNull();
  });
});

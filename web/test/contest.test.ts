// Open contests: the clear-text terms must be exactly what the commitment binds, and the per-wallet
// daily submission limit counts recorded attempts per task.
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { type TaskTerms, commitmentOfTerms } from "@enclaus/core";
import { contestTermsJson } from "../lib/contest.ts";
import { type Db, applyEvent, createTask, getTask } from "../lib/db.ts";
import { expiredContests, tidyContests } from "../lib/contest-payout.ts";
import { LIMITS, LimitError, checkContestSubmitLimits } from "../lib/limits.ts";
import { migratedDatabase } from "./migrated-db.ts";

const terms = (overrides: Partial<TaskTerms> = {}): TaskTerms => ({
  v: 1,
  taskId: "00000000000000c1",
  target: { kind: "source", source: "contract Scenario {}", scenarioEth: "20" },
  condition: { template: "funds-leave", asset: { kind: "eth" } },
  bountyUsdg: "2",
  maxAttempts: 1,
  requesterKey: "ab".repeat(32),
  salt: `0x${"cd".repeat(32)}`,
  contest: true,
  ...overrides,
});

describe("contest terms", () => {
  const task = (t: TaskTerms) => ({ id: "00000000000000c1", commitment: commitmentOfTerms(t), bountyUsdg: "2" });

  it("accepts terms that match the commitment and bounty", () => {
    const t = terms();
    expect(JSON.parse(contestTermsJson(t, task(t)))).toEqual(t);
  });

  it("refuses terms that are not a contest, do not match the commitment or name another bounty", () => {
    const t = terms();
    expect(() => contestTermsJson(undefined, task(t))).toThrow(/publicTerms/);
    const exclusive = terms({ contest: undefined });
    expect(() => contestTermsJson(exclusive, task(exclusive))).toThrow(/contest: true/);
    expect(() => contestTermsJson(terms({ bountyUsdg: "3" }), task(t))).toThrow(/commitment/);
    const other = terms({ bountyUsdg: "3" });
    expect(() => contestTermsJson(other, task(other))).toThrow(/different bounty/);
    expect(() => contestTermsJson(terms({ taskId: "00000000000000c2" }), task(t))).toThrow(/invalid contest terms/);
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

describe("contest submission limit", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  const wallet = "0x2222222222222222222222222222222222222222";
  const day = 1_796_000_000 - (1_796_000_000 % 86_400);
  beforeEach(async () => {
    sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id: "00000000000000c1", requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "contest", deadlineHours: 72 });
  });
  const attempt = (n: number, who: string, at: number) =>
    sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES ('00000000000000c1', ?, ?, 'condition-false', ?)").run(n, who, at);

  it("allows 5 per wallet per UTC day, counting only that wallet and that day", async () => {
    attempt(1, wallet, day - 10); // yesterday
    for (let n = 2; n < 2 + LIMITS.contestSubmitsPerDay - 1; n++) attempt(n, wallet.toUpperCase().replace("0X", "0x"), day + n);
    attempt(20, "0x3333333333333333333333333333333333333333", day + 30);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 100)).resolves.toBeUndefined();
    attempt(21, wallet, day + 40);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 100)).rejects.toThrow(LimitError);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 86_400)).resolves.toBeUndefined();
  });
});

describe("contest upkeep (cron)", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  const id = "00000000000000c1";
  beforeEach(async () => {
    sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id, requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "contest", deadlineHours: 72 });
    await applyEvent(db, id, "publish");
  });

  it("picks only open contests past their deadline", () => {
    const row = { id: "a", kind: "contest" as const, state: "open" as const, created_at: 1000, deadline_hours: 1 };
    expect(expiredContests([row, { ...row, id: "b", created_at: 2000 }, { ...row, id: "c", kind: "exclusive" }, { ...row, id: "d", state: "checking" }], 4600)).toEqual(["a"]);
  });

  it("expires an open contest after its deadline, and leaves a running one alone", async () => {
    const created = (await getTask(db, id))!.created_at;
    expect(await tidyContests(db, created + 71 * 3600)).toEqual([]);
    expect(await tidyContests(db, created + 72 * 3600)).toEqual([`${id} expired`]);
    expect((await getTask(db, id))!.state).toBe("expired");
  });

  it("reopens a check that died before recording, and finishes a recorded win", async () => {
    await applyEvent(db, id, "submit");
    sqlite.exec(`UPDATE tasks SET updated_at = 0 WHERE id = '${id}'`);
    const now = (await getTask(db, id))!.created_at + 3600;
    expect(await tidyContests(db, now)).toEqual([`${id} reopened after a stuck check`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "open", attempts_used: 1 });

    await applyEvent(db, id, "submit");
    sqlite.exec(`UPDATE tasks SET updated_at = 0 WHERE id = '${id}'`);
    sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES (?, 2, ?, 'condition-true', 1)").run(id, "0x2222222222222222222222222222222222222222");
    expect(await tidyContests(db, now)).toEqual([`${id} win recorded late`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "won", worker: "0x2222222222222222222222222222222222222222", winning_attempt: 2 });
  });
});

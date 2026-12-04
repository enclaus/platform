// Participant counts and the contest daily limit with failed submissions, on a SQLite copy of the schema.
import { migratedDatabase } from "./migrated-db.ts";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import { createTask } from "../lib/db.ts";
import { LIMITS, LimitError, checkContestSubmitLimits } from "../lib/limits.ts";
import { EMPTY, participationByTask, participationOf, participationText, recordTaskEvent, withLegacy } from "../lib/participants.ts";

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

const requester = "0x1111111111111111111111111111111111111111";
const alice = "0x2222222222222222222222222222222222222222";
const bob = "0x3333333333333333333333333333333333333333";
const contestId = "00000000000000c1";
const exclusiveId = "00000000000000e1";
let db: Db;
let sqlite: DatabaseSync;

function addAttempt(taskId: string, attempt: number, worker: string, outcome: string, at = Math.floor(Date.now() / 1000)) {
  sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES (?, ?, ?, ?, ?)").run(taskId, attempt, worker, outcome, at);
}

beforeEach(async () => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
  const base = { requester, bountyUsdg: "5", maxAttempts: 10, commitment: `0x${"ab".repeat(32)}`, publicSummary: "t", deadlineHours: 72 };
  await createTask(db, { ...base, id: contestId, kind: "contest" });
  await createTask(db, { ...base, id: exclusiveId });
});

describe("participation", () => {
  it("counts distinct wallets across verdicts and failed submissions", async () => {
    await recordTaskEvent(db, { taskId: contestId, wallet: alice, kind: "submit-failed", attempt: 1, detail: "the arbiter refused the submission" });
    await recordTaskEvent(db, { taskId: contestId, wallet: alice.toUpperCase().replace("0X", "0x"), kind: "submit-failed", attempt: 2 });
    addAttempt(contestId, 3, bob, "condition-false");
    addAttempt(contestId, 4, bob.toUpperCase().replace("0X", "0x"), "condition-true");
    const counts = await participationOf(db, contestId);
    expect(counts).toEqual({ submitters: 2, verdicts: 2, failed: 2, requesters: 0 });
    expect(participationText("contest", counts)).toBe("2 wallets entered · 2 verdicts · 2 stopped before a verdict");
  });

  it("counts requests for exclusive tasks and fills in old tasks", async () => {
    await recordTaskEvent(db, { taskId: exclusiveId, wallet: alice, kind: "request" });
    await recordTaskEvent(db, { taskId: exclusiveId, wallet: bob, kind: "request" });
    await recordTaskEvent(db, { taskId: exclusiveId, wallet: bob, kind: "request" });
    const counts = await participationOf(db, exclusiveId);
    expect(counts.requesters).toBe(2);
    expect(participationText("exclusive", counts)).toBe("2 wallets asked");
    // Before task_events: an approved worker means at least one wallet asked.
    expect(withLegacy({ kind: "exclusive", worker: alice }, EMPTY).requesters).toBe(1);
    expect(withLegacy({ kind: "exclusive", worker: null }, EMPTY).requesters).toBe(0);
    expect(withLegacy({ kind: "contest", worker: alice }, EMPTY).requesters).toBe(0);
  });

  it("groups every task in one query", async () => {
    addAttempt(contestId, 1, alice, "condition-true");
    await recordTaskEvent(db, { taskId: exclusiveId, wallet: bob, kind: "request" });
    const all = await participationByTask(db);
    expect(all.get(contestId)?.submitters).toBe(1);
    expect(all.get(exclusiveId)?.requesters).toBe(1);
    expect(participationText("contest", EMPTY)).toBe("No entries");
    expect(participationText("exclusive", EMPTY)).toBe("Nobody asked");
  });

  it("never throws when the log write fails", async () => {
    await expect(recordTaskEvent(db, { taskId: "ffffffffffffffff", wallet: alice, kind: "request" })).resolves.toBeUndefined();
  });

  it("cuts long details", async () => {
    await recordTaskEvent(db, { taskId: contestId, wallet: alice, kind: "submit-failed", detail: "x".repeat(1000) });
    const row = sqlite.prepare("SELECT length(detail) AS n FROM task_events").get() as { n: number };
    expect(row.n).toBe(300);
  });
});

describe("contest daily limit", () => {
  it("counts failed submissions together with verdicts", async () => {
    const now = Math.floor(Date.now() / 1000);
    addAttempt(contestId, 1, alice, "condition-false", now);
    for (let i = 0; i < LIMITS.contestSubmitsPerDay - 1; i++) {
      await recordTaskEvent(db, { taskId: contestId, wallet: alice, kind: "submit-failed", attempt: i + 2 }, now);
    }
    await expect(checkContestSubmitLimits(db, contestId, alice, now)).rejects.toBeInstanceOf(LimitError);
    await expect(checkContestSubmitLimits(db, contestId, bob, now)).resolves.toBeUndefined();
    // A new UTC day starts the count again.
    await expect(checkContestSubmitLimits(db, contestId, alice, now + 86_400)).resolves.toBeUndefined();
  });
});

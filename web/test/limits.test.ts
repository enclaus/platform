// Pre-launch limits on a SQLite copy of the schema (same adapter as db.test.ts).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import { createTask, newTaskId } from "../lib/db.ts";
import { LIMITS, LimitError, checkEnclaveStart, checkPostLimits, checkRequestLimits, checkSubmitLimits, takeSlot } from "../lib/limits.ts";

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
const worker = "0x2222222222222222222222222222222222222222";
let db: Db;
let sqlite: DatabaseSync;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_init.sql", "0002_refund_tx.sql", "0003_arbiter_state.sql", "0004_agreement_contract.sql", "0005_rate_events.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  db = d1(sqlite);
});

const post = () => createTask(db, { id: newTaskId(), requester, bountyUsdg: "1", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "Exploit check", deadlineHours: 72 });

describe("limits", () => {
  it("caps unfinished tasks per requester, and lets a finished one make room", async () => {
    for (let i = 0; i < LIMITS.openTasksPerRequester; i++) {
      await checkPostLimits(db, requester);
      await post();
    }
    await expect(checkPostLimits(db, requester)).rejects.toBeInstanceOf(LimitError);
    sqlite.exec("UPDATE tasks SET state = 'cancelled' WHERE rowid = 1");
    await expect(checkPostLimits(db, requester)).resolves.toBeUndefined();
  });

  it("counts within the window only, per wallet", async () => {
    const now = 1_800_000_000;
    for (let i = 0; i < 3; i++) await takeSlot(db, worker, "submit", 3600, 3, "too many", now);
    await expect(takeSlot(db, worker, "submit", 3600, 3, "too many", now)).rejects.toThrow("too many");
    await expect(takeSlot(db, requester, "submit", 3600, 3, "too many", now)).resolves.toBeUndefined();
    await expect(takeSlot(db, worker, "submit", 3600, 3, "too many", now + 3601)).resolves.toBeUndefined();
  });

  it("caps submissions per hour and enclave starts per day", async () => {
    for (let i = 0; i < LIMITS.submitsPerHour; i++) await checkSubmitLimits(db, worker);
    await expect(checkSubmitLimits(db, worker)).rejects.toThrow(/per hour/);
    for (let i = 0; i < 2; i++) await checkEnclaveStart(db, 2);
    await expect(checkEnclaveStart(db, 2)).rejects.toThrow(/daily start budget/);
  });

  it("caps tasks a worker holds", async () => {
    for (let i = 0; i < LIMITS.heldTasksPerWorker; i++) {
      const task = await post();
      sqlite.prepare("UPDATE tasks SET state = 'requested', worker = ? WHERE id = ?").run(worker, task.id);
      sqlite.exec("UPDATE tasks SET requester = '0x3333333333333333333333333333333333333333'");
    }
    await expect(checkRequestLimits(db, worker)).rejects.toThrow(/hold/);
  });
});

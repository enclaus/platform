// Person-sealed boxes (docs/plan-pq-v3.md, Part 1): the holder backfill (migration 0013), deletion
// 30 days after a task is paid or refunded, and the requester's re-seal to a v3 key.

import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { generateXWingKeyPair, recipientIdOf } from "@enclaus/core";
import { type Db, type TaskRow, addBox, boxesOf, getTask } from "../lib/db.ts";
import { PERSON_BOX_RETENTION_DAYS, PersonBoxError, pruneFinishedPersonBoxes, replaceRequesterTerms } from "../lib/person-boxes.ts";

const migrationsDir = new URL("../migrations/", import.meta.url);
const DAY = 86_400;
const NOW = 1_800_000_000;

/** Every migration in order, optionally stopping before one (to seed rows the way older code wrote them). */
function database(stopBefore?: string): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF");
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    if (stopBefore && name >= stopBefore) break;
    sqlite.exec(readFileSync(new URL(name, migrationsDir), "utf8"));
  }
  sqlite.exec("DELETE FROM reputation_lines");
  return sqlite;
}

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

function insertTask(sqlite: DatabaseSync, id: string, state: string, updatedAt: number, extra: { kind?: string; workerKey?: string; workerKeyV2?: string } = {}) {
  sqlite
    .prepare("INSERT INTO tasks (id, requester, kind, state, bounty_usdg, max_attempts, commitment, public_summary, deadline_hours, worker, worker_key, worker_key_v2, created_at, updated_at) VALUES (?, ?, ?, ?, '1', 3, ?, 's', 72, ?, ?, ?, ?, ?)")
    .run(id, "0x1111111111111111111111111111111111111111", extra.kind ?? "exclusive", state, `0x${"ab".repeat(32)}`, extra.workerKey ? "0x2222222222222222222222222222222222222222" : null, extra.workerKey ?? null, extra.workerKeyV2 ?? null, updatedAt - 1000, updatedAt);
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

describe("migration 0013: holder backfill", () => {
  it("marks exploits and the first terms box as the arbiter's, verdict details as the requester's, leaves other terms NULL", () => {
    const sqlite = database("0013");
    insertTask(sqlite, "a".repeat(16), "paid", NOW);
    const box = sqlite.prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, created_at) VALUES (?, ?, ?, ?, ?, '{}', ?)");
    box.run("terms-arbiter", "a".repeat(16), "terms", null, "arb", NOW); // inserted first by POST /api/tasks
    box.run("terms-requester", "a".repeat(16), "terms", null, "req", NOW);
    box.run("terms-worker", "a".repeat(16), "terms", null, "wrk", NOW);
    box.run("exploit-1", "a".repeat(16), "exploit", 1, "arb", NOW);
    box.run("details-1", "a".repeat(16), "verdict-details", 1, "req", NOW);
    sqlite.exec(readFileSync(new URL("0013_box_holder.sql", migrationsDir), "utf8"));
    const holders = Object.fromEntries((sqlite.prepare("SELECT id, holder FROM boxes").all() as { id: string; holder: string | null }[]).map((row) => [row.id, row.holder]));
    expect(holders).toEqual({ "terms-arbiter": "arbiter", "terms-requester": null, "terms-worker": null, "exploit-1": "arbiter", "details-1": "requester" });
  });
});

describe("retention: person-sealed boxes after a task finishes", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  beforeEach(() => {
    sqlite = database();
    db = d1(sqlite);
  });

  async function seed(id: string, state: string, finishedAt: number) {
    insertTask(sqlite, id, state, finishedAt);
    await addBox(db, { id: `${id}-ta`, task_id: id, kind: "terms", attempt: null, recipient: "arb", body: "{}", holder: "arbiter" });
    await addBox(db, { id: `${id}-tr`, task_id: id, kind: "terms", attempt: null, recipient: "req", body: "{}", holder: "requester" });
    await addBox(db, { id: `${id}-tw`, task_id: id, kind: "terms", attempt: null, recipient: "wrk", body: "{}", holder: "worker" });
    await addBox(db, { id: `${id}-x1`, task_id: id, kind: "exploit", attempt: 1, recipient: "arb", body: "{}", holder: "arbiter" });
    await addBox(db, { id: `${id}-d1`, task_id: id, kind: "verdict-details", attempt: 1, recipient: "req", body: "{}", holder: "requester" });
  }

  it("deletes person copies 30 days after paid or refunded, keeps the arbiter's copy and the exploits", async () => {
    const old = NOW - PERSON_BOX_RETENTION_DAYS * DAY;
    await seed("1".repeat(16), "paid", old);
    await seed("2".repeat(16), "refunded", old - DAY);
    await seed("3".repeat(16), "paid", old + 60); // 30 days minus a minute: kept
    await seed("4".repeat(16), "working", old - 10 * DAY); // live: kept
    await seed("5".repeat(16), "cancelled", old - 10 * DAY); // not paid or refunded: kept
    // An older box with no holder (backfill left it NULL): a person's copy.
    sqlite.prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, holder, created_at) VALUES ('legacy', ?, 'terms', NULL, 'r2', '{}', NULL, 0)").run("1".repeat(16));

    expect(await pruneFinishedPersonBoxes(db, NOW)).toBe(7);
    const left = ids(sqlite.prepare("SELECT id FROM boxes").all() as { id: string }[]);
    expect(left.filter((id) => id.startsWith("1111") || id.startsWith("2222"))).toEqual(["1111111111111111-ta", "1111111111111111-x1", "2222222222222222-ta", "2222222222222222-x1"]);
    expect(left.filter((id) => id.startsWith("3333"))).toHaveLength(5);
    expect(left.filter((id) => id.startsWith("4444"))).toHaveLength(5);
    expect(left.filter((id) => id.startsWith("5555"))).toHaveLength(5);
    expect(await pruneFinishedPersonBoxes(db, NOW)).toBe(0);
  });

  it("works in batches", async () => {
    await seed("1".repeat(16), "paid", NOW - 40 * DAY);
    expect(await pruneFinishedPersonBoxes(db, NOW, 2)).toBe(2);
    expect(await pruneFinishedPersonBoxes(db, NOW, 2)).toBe(1);
    expect(await pruneFinishedPersonBoxes(db, NOW, 2)).toBe(0);
  });
});

describe("re-seal: the requester replaces their own terms copy with one sealed to v3", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  let task: TaskRow;
  let workerKeyV2: string;
  const id = "c".repeat(16);
  const newBox = { id: "n".repeat(64), to: "f".repeat(64), body: '{"v":2}' };

  beforeEach(async () => {
    sqlite = database();
    db = d1(sqlite);
    workerKeyV2 = (await generateXWingKeyPair()).publicKey;
    insertTask(sqlite, id, "working", NOW, { workerKey: "e".repeat(64), workerKeyV2 });
    task = (await getTask(db, id))!;
    // Older rows with NULL holders, as after the backfill: arbiter first, then requester, then worker.
    const box = sqlite.prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, holder, created_at) VALUES (?, ?, 'terms', NULL, ?, '{}', ?, 0)");
    box.run("arb", id, "arbiter-key-id", "arbiter");
    box.run("req", id, "old-requester-key-id", null);
    box.run("wrk", id, await recipientIdOf(workerKeyV2), null);
  });

  it("replaces the requester's copy and marks the new one", async () => {
    await replaceRequesterTerms(db, task, newBox, "req");
    const rows = await boxesOf(db, id, "terms");
    expect(ids(rows)).toEqual(["arb", newBox.id, "wrk"].sort());
    expect(rows.find((row) => row.id === newBox.id)?.holder).toBe("requester");
  });

  it("refuses to replace the arbiter's or the worker's copy", async () => {
    await expect(replaceRequesterTerms(db, task, newBox, "arb")).rejects.toThrow(/your own copy/);
    await expect(replaceRequesterTerms(db, task, newBox, "wrk")).rejects.toThrow(/not the worker's/);
    await expect(replaceRequesterTerms(db, task, newBox, "nope")).rejects.toThrow(PersonBoxError);
    expect(await boxesOf(db, id, "terms")).toHaveLength(3);
  });

  it("refuses finished tasks, contests and a key that already has a copy", async () => {
    await expect(replaceRequesterTerms(db, task, { ...newBox, to: "arbiter-key-id" }, "req")).rejects.toThrow(/already sealed/);
    await expect(replaceRequesterTerms(db, { ...task, state: "paid" }, newBox, "req")).rejects.toThrow(/finished/);
    await expect(replaceRequesterTerms(db, { ...task, kind: "contest" }, newBox, "req")).rejects.toThrow(/public/);
  });
});

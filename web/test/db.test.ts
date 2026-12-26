// Data layer tests on Node's built-in SQLite, running the real migration file, through a tiny
// adapter that behaves like Cloudflare D1. No extra packages.

import { migratedDatabase } from "./migrated-db.ts";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { IllegalTransitionError, generateKeyPair, generateXWingKeyPair, recipientIdOf } from "@enclaus/core";
import { ConflictError, type Db, addBox, applyEvent, boxesOf, consumeNonce, createTask, findArbiterTerms, getTask, newTaskId, openTasks, tasksForWorker, tasksOf } from "../lib/db.ts";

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

let db: Db;
let sqlite: DatabaseSync;
const requester = "0x1111111111111111111111111111111111111111";
const newTask = () => createTask(db, { id: newTaskId(), requester, bountyUsdg: "50", maxAttempts: 2, commitment: `0x${"ab".repeat(32)}`, publicSummary: "Exploit check, 1 contract", deadlineHours: 72 });

beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
});

describe("sign-in nonces", () => {
  it("accepts a nonce once and refuses the replay", async () => {
    const expires = Math.floor(Date.now() / 1000) + 600;
    expect(await consumeNonce(db, "n1", expires)).toBe(true);
    expect(await consumeNonce(db, "n1", expires)).toBe(false);
    expect(await consumeNonce(db, "n2", expires)).toBe(true);
  });
});

describe("tasks", () => {
  it("creates a draft and lists it for its requester only", async () => {
    const task = await newTask();
    expect(task.state).toBe("draft");
    expect(task.id).toMatch(/^[0-9a-f]{16}$/);
    expect((await tasksOf(db, requester)).map((t) => t.id)).toEqual([task.id]);
    expect(await tasksOf(db, "0x2222222222222222222222222222222222222222")).toEqual([]);
  });

  it("follows lifecycle v2: publish, request, lock to that worker, submit, condition true -> paid", async () => {
    const task = await newTask();
    await applyEvent(db, task.id, "publish");
    expect((await openTasks(db)).map((t) => t.id)).toEqual([task.id]);
    await applyEvent(db, task.id, "request", { worker: "0xw", worker_key: "ab".repeat(32) });
    expect((await tasksForWorker(db, "0xw")).map((t) => t.id)).toEqual([task.id]);
    await applyEvent(db, task.id, "lock", { agreement_id: "23", agreement_expires_at: 1_800_000_000 });
    await applyEvent(db, task.id, "submit");
    const paid = await applyEvent(db, task.id, "conditionTrue");
    expect(paid).toMatchObject({ state: "paid", attempts_used: 1, agreement_id: "23", agreement_expires_at: 1_800_000_000, worker: "0xw" });
  });

  it("a declined request clears the worker and puts the task back on the market", async () => {
    const task = await newTask();
    await applyEvent(db, task.id, "publish");
    await applyEvent(db, task.id, "request", { worker: "0xw", worker_key: "ab".repeat(32), worker_key_v2: "cd".repeat(1216) });
    expect(await applyEvent(db, task.id, "decline")).toMatchObject({ state: "open", worker: null, worker_key: null, worker_key_v2: null });
  });

  it("a worker out of attempts leaves the task exhausted until the deadline refund", async () => {
    const task = await newTask();
    await applyEvent(db, task.id, "publish");
    await applyEvent(db, task.id, "request", { worker: "0xw" });
    await applyEvent(db, task.id, "lock", { agreement_id: "24" });
    for (let i = 0; i < 2; i++) {
      await applyEvent(db, task.id, "submit");
      await applyEvent(db, task.id, "conditionFalse");
    }
    expect((await getTask(db, task.id))!.state).toBe("exhausted");
    expect((await applyEvent(db, task.id, "deadlinePassed")).state).toBe("refunded");
  });

  it("refuses events the lifecycle forbids", async () => {
    const task = await newTask();
    await expect(applyEvent(db, task.id, "conditionTrue")).rejects.toThrow(IllegalTransitionError);
    await expect(applyEvent(db, task.id, "deadlinePassed")).rejects.toThrow(IllegalTransitionError);
    await expect(applyEvent(db, task.id, "lock")).rejects.toThrow(IllegalTransitionError); // no lock without a requesting worker
  });

  it("lets only one of two racing updates win", async () => {
    const task = await newTask();
    await applyEvent(db, task.id, "publish");
    const results = await Promise.allSettled([applyEvent(db, task.id, "request", { worker: "0xa" }), applyEvent(db, task.id, "request", { worker: "0xb" })]);
    // node:sqlite is synchronous, so the second request sees "requested" and the lifecycle refuses it;
    // on D1 the compare-and-set UPDATE catches the same race as a ConflictError.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("the database itself refuses changes to a finished task and unknown states", async () => {
    const task = await newTask();
    await applyEvent(db, task.id, "cancel");
    expect(() => sqlite.prepare("UPDATE tasks SET state = 'open' WHERE id = ?").run(task.id)).toThrow(/final/);
    const other = await newTask();
    expect(() => sqlite.prepare("UPDATE tasks SET state = 'stolen' WHERE id = ?").run(other.id)).toThrow(/CHECK/);
    expect(() => sqlite.prepare("UPDATE tasks SET attempts_used = 99 WHERE id = ?").run(other.id)).toThrow(/CHECK/);
  });

  it("detects a change between our read and our write as a conflict (compare-and-set)", async () => {
    const task = await newTask();
    // A wrapper that lets another writer move the task to 'open' right after we read it as 'draft'.
    let raced = false;
    const racing: Db = {
      prepare(sql: string) {
        const inner = db.prepare(sql);
        if (!sql.startsWith("SELECT * FROM tasks")) return inner;
        const wrapped = {
          bind: (...values: unknown[]) => {
            inner.bind(...values);
            return wrapped;
          },
          first: async <T>() => {
            const row = await inner.first<T>();
            if (!raced) {
              raced = true;
              sqlite.prepare("UPDATE tasks SET state = 'cancelled', updated_at = updated_at + 1 WHERE id = ?").run(task.id);
            }
            return row;
          },
          all: inner.all.bind(inner),
          run: inner.run.bind(inner),
        };
        return wrapped;
      },
    };
    await expect(applyEvent(racing, task.id, "publish")).rejects.toThrow(ConflictError);
    expect((await getTask(db, task.id))!.agreement_id).toBeNull(); // our write did not land
  });
});

describe("boxes", () => {
  it("stores sealed boxes per task, kind and recipient", async () => {
    const task = await newTask();
    await addBox(db, { id: "h1", task_id: task.id, kind: "terms", attempt: null, recipient: "arbiterkey", body: "{}", holder: "arbiter" });
    await addBox(db, { id: "h2", task_id: task.id, kind: "terms", attempt: null, recipient: "requesterkey", body: "{}", holder: "requester" });
    expect((await boxesOf(db, task.id, "terms")).map((b) => b.id)).toEqual(["h1", "h2"]);
    expect((await boxesOf(db, task.id, "terms", "requesterkey")).map((b) => b.id)).toEqual(["h2"]);
    await expect(addBox(db, { id: "h1", task_id: task.id, kind: "terms", attempt: null, recipient: "x", body: "{}", holder: "requester" })).rejects.toThrow();
  });

  it("findArbiterTerms: a terms box sealed to the arbiter's X-Wing (v2) key is found by its key id, not the v1 key", async () => {
    const task = await newTask();
    const v1 = await generateKeyPair();
    const v2 = await generateXWingKeyPair();
    // A post seals the arbiter's terms box to v2 (the default since 2026-12-04); the recipient is stored as the v2 key id.
    await addBox(db, { id: "t-arb", task_id: task.id, kind: "terms", attempt: null, recipient: await recipientIdOf(v2.publicKey), body: '{"v2":true}', holder: "arbiter" });
    const arbiter = { sealingPublicKey: v1.publicKey, sealingPublicKeyV2: v2.publicKey };
    // The v1-only lookup (the bug) misses it; findArbiterTerms finds it via the v2 key id.
    expect((await boxesOf(db, task.id, "terms", v1.publicKey))[0]).toBeUndefined();
    expect((await findArbiterTerms(db, task.id, arbiter))?.id).toBe("t-arb");
  });

  it("findArbiterTerms: a v1-sealed box is still found by the v1 key", async () => {
    const task = await newTask();
    const v1 = await generateKeyPair();
    const v2 = await generateXWingKeyPair();
    await addBox(db, { id: "t-v1", task_id: task.id, kind: "terms", attempt: null, recipient: v1.publicKey, body: '{"v1":true}', holder: "arbiter" });
    expect((await findArbiterTerms(db, task.id, { sealingPublicKey: v1.publicKey, sealingPublicKeyV2: v2.publicKey }))?.id).toBe("t-v1");
    // No box at all -> undefined.
    const empty = await newTask();
    expect(await findArbiterTerms(db, empty.id, { sealingPublicKey: v1.publicKey, sealingPublicKeyV2: null })).toBeUndefined();
  });
});

describe("open contests", () => {
  const newContest = () =>
    createTask(db, { id: newTaskId(), requester, kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "Open contest", deadlineHours: 72 });

  it("takes submissions past the task-wide cap, then records the winner and pays", async () => {
    const task = await newContest();
    expect(task.kind).toBe("contest");
    await applyEvent(db, task.id, "publish");
    for (let i = 0; i < 3; i++) {
      await applyEvent(db, task.id, "submit");
      await applyEvent(db, task.id, "conditionFalse");
    }
    await applyEvent(db, task.id, "submit");
    const won = await applyEvent(db, task.id, "win", { worker: "0x2222222222222222222222222222222222222222", winning_attempt: 4, won_at: 1234 });
    expect([won.state, won.attempts_used, won.worker, won.won_at]).toEqual(["won", 4, "0x2222222222222222222222222222222222222222", 1234]);
    expect((await applyEvent(db, task.id, "lock", { agreement_id: "60", lock_tx: "0xlock" })).state).toBe("paying");
    expect((await applyEvent(db, task.id, "conditionTrue", { release_tx: "0xrelease" })).state).toBe("paid");
  });

  it("expires with no winner, and an expired task is final", async () => {
    const task = await newContest();
    await applyEvent(db, task.id, "publish");
    expect((await applyEvent(db, task.id, "deadlinePassed")).state).toBe("expired");
    expect(() => sqlite.exec(`UPDATE tasks SET state = 'open' WHERE id = '${task.id}'`)).toThrow(/final/);
  });

  it("keeps the task-wide cap for exclusive tasks in the database itself", async () => {
    const task = await newTask();
    expect(() => sqlite.exec(`UPDATE tasks SET attempts_used = 3 WHERE id = '${task.id}'`)).toThrow(/CHECK/);
    expect(() => sqlite.exec(`UPDATE tasks SET kind = 'other' WHERE id = '${task.id}'`)).toThrow(/CHECK/);
  });
});

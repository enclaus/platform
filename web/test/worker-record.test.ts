// Worker record and board, on a SQLite copy of the schema. Checks counts come only from recorded
// facts (attempts, task_events, paid tasks) and that payouts link to their release transactions.
import { migratedDatabase } from "./migrated-db.ts";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import { workerBoard, workerRecord } from "../lib/worker-record.ts";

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

const ALICE = "0xAAaAAAAAaAaaAaAAAaAAAAAaaAAaAaaaaAAaAAa1"; // mixed case on purpose
const alice = ALICE.toLowerCase();
const BOB = "0xBbBbBBBbBBbBBBBbbbBBbBbBbBBBbbBBbbBbBbB2";
const KESTREL = "0x24e4e84da7f9efe14abdbbf16daf38a860a64c5a"; // in OUR_WORKERS
const requester = "0x1111111111111111111111111111111111111111";

let sqlite: DatabaseSync;
let db: Db;

function addTask(id: string, opts: { state?: string; kind?: string; worker?: string; bounty?: string; releaseTx?: string; at?: number } = {}) {
  const at = opts.at ?? 1_765_000_000;
  sqlite
    .prepare(
      `INSERT INTO tasks (id, requester, kind, state, bounty_usdg, max_attempts, attempts_used, commitment, public_summary, chain_id, deadline_hours, worker, release_tx, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 10, 0, ?, 't', 4663, 72, ?, ?, ?, ?)`,
    )
    .run(id, requester, opts.kind ?? "exclusive", opts.state ?? "open", opts.bounty ?? "5", `0x${"ab".repeat(32)}`, opts.worker ?? null, opts.releaseTx ?? null, at, at);
}

function addAttempt(taskId: string, attempt: number, worker: string, outcome: string, at = 1_765_000_000) {
  sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES (?, ?, ?, ?, ?)").run(taskId, attempt, worker, outcome, at);
}

function addEvent(taskId: string, wallet: string, kind: string, at = 1_765_000_000) {
  sqlite.prepare("INSERT INTO task_events (task_id, wallet, kind, at) VALUES (?, ?, ?, ?)").run(taskId, wallet.toLowerCase(), kind, at);
}

beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
});

describe("workerRecord", () => {
  it("counts attempts, proven, payouts and first/last from recorded facts", async () => {
    addTask("00000000000000a1", { state: "paid", worker: BOB, bounty: "10", releaseTx: `0x${"11".repeat(32)}`, at: 1_765_000_500 });
    addTask("00000000000000a2", { state: "open" });
    // Alice: one proven attempt on a1 (she is not the paid worker here), one failed submission on a2, one request on a2.
    addAttempt("00000000000000a1", 1, ALICE, "condition-false", 1_765_000_100);
    addAttempt("00000000000000a1", 2, ALICE, "condition-true", 1_765_000_200);
    addEvent("00000000000000a2", ALICE, "submit-failed", 1_765_000_050);
    addEvent("00000000000000a2", ALICE, "request", 1_765_000_010);

    const rec = await workerRecord(db, alice);
    expect(rec.address.toLowerCase()).toBe(alice); // returned checksummed
    expect(rec.address).toHaveLength(42);
    expect(rec.tasksAttempted).toBe(2); // a1 and a2
    expect(rec.exploitsSubmitted).toBe(2); // two verdicts on a1
    expect(rec.exploitsProven).toBe(1);
    expect(rec.paidTasks).toBe(0);
    expect(rec.usdgEarned).toBe("0.00");
    expect(rec.firstActivity).toBe(1_765_000_010);
    expect(rec.lastActivity).toBe(1_765_000_200);
    expect(rec.payouts).toHaveLength(0);
    // best outcome per task: a1 -> proven, a2 -> failed (beats requested)
    const byTask = Object.fromEntries(rec.tasks.map((t) => [t.taskId, t.outcome]));
    expect(byTask["00000000000000a1"]).toBe("proven");
    expect(byTask["00000000000000a2"]).toBe("failed");
  });

  it("records payouts with their release transaction and folds payout time into last active", async () => {
    const tx = `0x${"22".repeat(32)}`;
    addTask("00000000000000b1", { state: "paid", worker: BOB, bounty: "7.5", releaseTx: tx, at: 1_765_100_000 });
    addAttempt("00000000000000b1", 1, BOB, "condition-true", 1_765_099_000);
    const rec = await workerRecord(db, BOB);
    expect(rec.paidTasks).toBe(1);
    expect(rec.usdgEarned).toBe("7.50");
    expect(rec.exploitsProven).toBe(1);
    expect(rec.lastActivity).toBe(1_765_100_000); // payout time, later than the attempt
    expect(rec.payouts).toEqual([{ taskId: "00000000000000b1", usdg: "7.50", tx, txUrl: `https://robinhoodchain.blockscout.com/tx/${tx}`, at: 1_765_100_000 }]);
  });

  it("returns zeroes for an unknown wallet and never throws", async () => {
    const rec = await workerRecord(db, "0x9999999999999999999999999999999999999999");
    expect(rec).toMatchObject({ tasksAttempted: 0, exploitsSubmitted: 0, exploitsProven: 0, paidTasks: 0, usdgEarned: "0.00", firstActivity: null, lastActivity: null, payouts: [], tasks: [] });
  });

  it("rejects a value that is not an address", async () => {
    await expect(workerRecord(db, "not-an-address")).rejects.toThrow(/address/);
  });

  it("labels our own worker", async () => {
    addTask("00000000000000c1", { state: "paid", worker: KESTREL, bounty: "1", releaseTx: `0x${"33".repeat(32)}` });
    addAttempt("00000000000000c1", 1, KESTREL, "condition-true");
    const rec = await workerRecord(db, KESTREL);
    expect(rec.isOwn).toBe(true);
    expect(rec.label).toMatch(/Kestrel/);
  });
});

describe("workerBoard", () => {
  it("lists every wallet with activity, ranked by proven then paid then attempts", async () => {
    addTask("00000000000000d1", { state: "paid", worker: BOB, bounty: "10", releaseTx: `0x${"44".repeat(32)}`, at: 1_765_000_900 });
    addAttempt("00000000000000d1", 1, BOB, "condition-true", 1_765_000_800);
    addAttempt("00000000000000d1", 2, ALICE, "condition-false", 1_765_000_700);
    addEvent("00000000000000d1", "0xccccccccccccccccccccccccccccccccccccccc3", "request", 1_765_000_600);

    const board = await workerBoard(db);
    const addrs = board.map((r) => r.address.toLowerCase());
    expect(addrs).toContain(alice);
    expect(addrs).toContain(BOB.toLowerCase());
    expect(addrs).toContain("0xccccccccccccccccccccccccccccccccccccccc3");
    // Bob proved and was paid -> ranks first.
    expect(board[0].address.toLowerCase()).toBe(BOB.toLowerCase());
    const bob = board[0];
    expect(bob.exploitsProven).toBe(1);
    expect(bob.paidTasks).toBe(1);
    expect(bob.usdgEarned).toBe("10.00");
  });

  it("is empty with no workers", async () => {
    expect(await workerBoard(db)).toEqual([]);
  });
});

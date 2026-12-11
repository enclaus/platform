// Public metrics builder, on a SQLite copy of the schema. Checks every figure is derived from
// recorded facts: task state/kind/bounty, verdict outcomes, transactions, and the injected (best-
// effort) chain head and scan usage. The source-vs-deployed mode is only public for contests.
import { migratedDatabase } from "./migrated-db.ts";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import { type ScanUsage, buildMetrics } from "../lib/metrics.ts";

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

const NOW = 1_765_200_000; // fixed "now" for deterministic windows and daily buckets
const requester = "0x1111111111111111111111111111111111111111";
const worker = "0x2222222222222222222222222222222222222222";

let sqlite: DatabaseSync;
let db: Db;

interface TaskOpts {
  state?: string;
  kind?: string;
  bounty?: string;
  releaseTx?: string;
  refundTx?: string;
  publicTerms?: string;
  requester?: string;
  worker?: string;
  created?: number;
  updated?: number;
}

function addTask(id: string, o: TaskOpts = {}) {
  sqlite
    .prepare(
      `INSERT INTO tasks (id, requester, kind, state, bounty_usdg, max_attempts, attempts_used, commitment, public_summary, chain_id, deadline_hours, worker, release_tx, refund_tx, public_terms, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 10, 0, ?, 't', 4663, 72, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      o.requester ?? requester,
      o.kind ?? "exclusive",
      o.state ?? "open",
      o.bounty ?? "5",
      `0x${"ab".repeat(32)}`,
      o.worker ?? null,
      o.releaseTx ?? null,
      o.refundTx ?? null,
      o.publicTerms ?? null,
      o.created ?? NOW,
      o.updated ?? NOW,
    );
}

function addAttempt(taskId: string, attempt: number, w: string, outcome: string, at = NOW) {
  sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES (?, ?, ?, ?, ?)").run(taskId, attempt, w, outcome, at);
}

beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
  delete process.env.INTERNAL_WALLETS;
});
afterEach(() => {
  delete process.env.INTERNAL_WALLETS;
});

describe("buildMetrics", () => {
  it("counts tasks, modes, exploits, money and links payouts/refunds to transactions", async () => {
    // exclusive paid (mode sealed), contest deployed, contest source, exclusive refunded, a draft (ignored)
    const release = `0x${"11".repeat(32)}`;
    const refund = `0x${"22".repeat(32)}`;
    addTask("0000000000000a01", { state: "paid", kind: "exclusive", bounty: "10", worker, releaseTx: release, created: NOW - 2 * 86400, updated: NOW - 86400 });
    addTask("0000000000000a02", { state: "open", kind: "contest", publicTerms: JSON.stringify({ target: { kind: "fork" } }) });
    addTask("0000000000000a03", { state: "open", kind: "contest", publicTerms: JSON.stringify({ target: { kind: "source" } }) });
    addTask("0000000000000a04", { state: "refunded", kind: "exclusive", bounty: "4", worker, refundTx: refund, updated: NOW - 2 * 86400 });
    addTask("0000000000000a05", { state: "draft" }); // never counted

    addAttempt("0000000000000a01", 1, worker, "condition-false", NOW - 2 * 86400);
    addAttempt("0000000000000a01", 2, worker, "condition-true", NOW - 2 * 86400);
    addAttempt("0000000000000a04", 1, worker, "condition-false", NOW - 2 * 86400);

    const m = await buildMetrics(db, { block: 12345, scanUsage: null, now: NOW });

    expect(m.v).toBe(1);
    expect(m.block).toBe(12345);
    expect(m.totals.tasksPosted).toBe(4); // draft excluded
    expect(m.totals.tasksByKind).toEqual({ exclusive: 2, contest: 2 });
    expect(m.totals.tasksByMode).toEqual({ source: 1, deployed: 1, sealed: 2 }); // exclusive = sealed
    expect(m.totals.exploitsSubmitted).toBe(3);
    expect(m.totals.exploitsProven).toBe(1);
    expect(m.totals.paidTasks).toBe(1);
    expect(m.totals.usdgPaid).toBe("10.00");
    expect(m.totals.refundedTasks).toBe(1);
    expect(m.totals.usdgRefunded).toBe("4.00");
    expect(m.totals.requesters).toBe(1);
    expect(m.totals.workers).toBe(1);

    // on-chain: sum of payouts == usdgPaid, each linked
    expect(m.onChain.payouts).toHaveLength(1);
    expect(m.onChain.payouts[0]).toMatchObject({ taskId: "0000000000000a01", usdg: "10.00", tx: release, txUrl: `https://robinhoodchain.blockscout.com/tx/${release}` });
    expect(m.onChain.refunds).toHaveLength(1);
    expect(m.onChain.refunds[0]).toMatchObject({ taskId: "0000000000000a04", usdg: "4.00", tx: refund });

    // default rates
    expect(m.defaultRates.refundedShare).toBeCloseTo(0.5); // 1 refunded / (1 paid + 1 refunded)
    expect(m.defaultRates.expiredContestShare).toBe(0); // 0 expired / (1 paid + 0)

    // scans unavailable
    expect(m.scans.available).toBe(false);
  });

  it("builds windows and a daily series from the per-day rows", async () => {
    addTask("0000000000000b01", { state: "paid", bounty: "3", worker, releaseTx: `0x${"33".repeat(32)}`, created: NOW, updated: NOW });
    addTask("0000000000000b02", { state: "open", created: NOW - 10 * 86400 }); // within 30d, outside 7d
    addAttempt("0000000000000b01", 1, worker, "condition-true", NOW);

    const m = await buildMetrics(db, { block: null, scanUsage: null, now: NOW });
    expect(m.block).toBeNull();
    expect(m.windows["7d"].tasksPosted).toBe(1); // only today's
    expect(m.windows["30d"].tasksPosted).toBe(2);
    expect(m.windows["7d"].usdgPaid).toBe("3.00");
    expect(m.windows["7d"].exploitsProven).toBe(1);
    expect(m.daily).toHaveLength(30);
    const today = m.daily[0];
    expect(today.tasksPosted).toBe(1);
    expect(today.usdgPaid).toBe("3.00");
    expect(today.exploitsProven).toBe(1);
  });

  it("merges scan usage into totals, windows and the daily series", async () => {
    const today = new Date(NOW * 1000).toISOString().slice(0, 10);
    const scanUsage: ScanUsage = {
      totals: { "address-scan": 20, "address-scan-empty": 2, "partner-scan": 5, "paid-scan": 3, "free-scan": 1, found: 4, offer: 0, refused: 1 },
      days: [{ day: today, counts: { "address-scan": 7, "partner-scan": 2, "paid-scan": 1, found: 1 } }],
    };
    const m = await buildMetrics(db, { block: 1, scanUsage, now: NOW });
    expect(m.scans.available).toBe(true);
    if (!m.scans.available) throw new Error("unreachable");
    expect(m.scans.totals).toEqual({ addressChecks: 22, partnerChecks: 5, paidScans: 3, freeScans: 1, exploitsFound: 4 });
    expect(m.scans.windows["7d"]).toEqual({ addressChecks: 7, partnerChecks: 2, paidScans: 1, freeScans: 0, exploitsFound: 1 });
    expect(m.daily[0].scans).toEqual({ addressChecks: 7, partnerChecks: 2, paidScans: 1, freeScans: 0, exploitsFound: 1 });
  });

  it("excludes internal test wallets when INTERNAL_WALLETS is set", async () => {
    addTask("0000000000000c01", { state: "paid", bounty: "9", requester: worker, worker, releaseTx: `0x${"44".repeat(32)}` });
    process.env.INTERNAL_WALLETS = worker;
    const m = await buildMetrics(db, { block: null, scanUsage: null, now: NOW });
    expect(m.excludesInternalWallets).toBe(1);
    expect(m.totals.tasksPosted).toBe(0);
    expect(m.totals.usdgPaid).toBe("0.00");
  });
});

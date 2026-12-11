// Public, versioned market metrics for agents and dashboards (lib/stats.ts is the older, simpler
// summary; this is the richer "every figure checkable" endpoint modelled on priors.trade/api/metrics).
//
// Everything here is read from public facts only: task state, kind, bounty, dates and transaction
// hashes from the tasks table, verdict outcomes from attempts, and the scan API's daily counts
// (numbers only; no address, IP, wallet, source or exploit). Nothing sealed is read. Tasks where the
// requester or the worker is one of our own test wallets (INTERNAL_WALLETS) are left out.
//
// The target "mode" (unreleased source vs a deployed contract) is sealed inside the terms for
// exclusive tasks, so it is only public for open contests (public_terms). Exclusive tasks are
// therefore counted as `sealed` in byMode, not guessed.
import type { Db } from "./db";
import { optionalEnv } from "./env";
import { EXPLORER } from "./task-view";

/** Daily scan counts as the scan API's GET /v1/usage returns them (numbers only). */
export interface ScanUsage {
  totals: Record<string, number>;
  days: { day: string; counts: Record<string, number> }[];
}

export interface Metrics {
  v: 1;
  asOf: number;
  /** Robinhood Chain head when the metrics were built, or null when the RPC was unreachable. */
  block: number | null;
  excludesInternalWallets: number;
  explorer: string;
  totals: {
    tasksPosted: number;
    tasksByKind: { exclusive: number; contest: number };
    /** `sealed` = exclusive tasks whose target is sealed (mode is only public for contests). */
    tasksByMode: { source: number; deployed: number; sealed: number };
    exploitsSubmitted: number;
    exploitsProven: number;
    paidTasks: number;
    usdgPaid: string;
    refundedTasks: number;
    usdgRefunded: string;
    requesters: number;
    workers: number;
  };
  windows: Record<"7d" | "30d", Window>;
  daily: DailyRow[];
  defaultRates: {
    /** Locked tasks that ended refunded instead of paid: refunded / (paid + refunded), or null. */
    refundedShare: number | null;
    /** Contests that ran out of time with no winner: expired / (paid + expired), or null. */
    expiredContestShare: number | null;
  };
  /** Each money total is the sum of these, so every figure links to its transaction(s). */
  onChain: {
    payouts: TxRow[];
    refunds: TxRow[];
  };
  /** Scan-address checks from the scan API, or a note when it could not be reached. */
  scans:
    | {
        available: true;
        note: string;
        totals: ScanTotals;
        windows: Record<"7d" | "30d", ScanTotals>;
      }
    | { available: false; note: string };
}

interface Window {
  tasksPosted: number;
  exploitsSubmitted: number;
  exploitsProven: number;
  usdgPaid: string;
  usdgRefunded: string;
}

interface DailyRow {
  day: string;
  tasksPosted: number;
  exploitsSubmitted: number;
  exploitsProven: number;
  usdgPaid: string;
  usdgRefunded: string;
  scans: ScanTotals | null;
}

interface ScanTotals {
  addressChecks: number;
  partnerChecks: number;
  paidScans: number;
  freeScans: number;
  exploitsFound: number;
}

interface TxRow {
  taskId: string;
  usdg: string;
  tx: string;
  txUrl: string;
  at: number;
}

const usdg = (value: number) => value.toFixed(2);
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** The scan events the scan API records, grouped into the figures we show. */
function scanTotals(counts: Record<string, number>): ScanTotals {
  const n = (key: string) => counts[key] ?? 0;
  return {
    addressChecks: n("address-scan") + n("address-scan-empty"),
    partnerChecks: n("partner-scan") + n("partner-scan-empty"),
    paidScans: n("paid-scan"),
    freeScans: n("free-scan"),
    exploitsFound: n("found"),
  };
}

const emptyScanTotals = (): ScanTotals => ({ addressChecks: 0, partnerChecks: 0, paidScans: 0, freeScans: 0, exploitsFound: 0 });

function addScan(a: ScanTotals, b: ScanTotals): ScanTotals {
  return {
    addressChecks: a.addressChecks + b.addressChecks,
    partnerChecks: a.partnerChecks + b.partnerChecks,
    paidScans: a.paidScans + b.paidScans,
    freeScans: a.freeScans + b.freeScans,
    exploitsFound: a.exploitsFound + b.exploitsFound,
  };
}

export interface MetricsInput {
  /** Robinhood Chain head, or null when the RPC was unreachable (best-effort, set by the route). */
  block: number | null;
  /** The scan API's daily usage, or null when it could not be reached. */
  scanUsage: ScanUsage | null;
  now?: number;
}

/** Builds the full metrics document from the database and the two injected, best-effort inputs. */
export async function buildMetrics(db: Db, input: MetricsInput): Promise<Metrics> {
  const nowSec = input.now ?? Math.floor(Date.now() / 1000);
  const internal = optionalEnv("INTERNAL_WALLETS").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const marks = internal.map(() => "?").join(",");
  // Published task, neither side one of our test wallets. `prefix` lets the same predicate run against
  // a joined query (t.state, t.requester, t.worker).
  const realWith = (prefix: string) =>
    internal.length
      ? `${prefix}state <> 'draft' AND lower(${prefix}requester) NOT IN (${marks}) AND (${prefix}worker IS NULL OR lower(${prefix}worker) NOT IN (${marks}))`
      : `${prefix}state <> 'draft'`;
  const real = realWith("");
  const realT = realWith("t.");
  const bindReal = internal.length ? [...internal, ...internal] : [];

  // ---- all-time totals, by state and kind
  const byStateKind = (
    await db
      .prepare(`SELECT state, kind, COUNT(*) AS n, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS total FROM tasks WHERE ${real} GROUP BY state, kind`)
      .bind(...bindReal)
      .all<{ state: string; kind: string; n: number; total: number }>()
  ).results;
  const sum = (pick: (row: { state: string; kind: string; n: number; total: number }) => boolean, field: "n" | "total") =>
    byStateKind.filter(pick).reduce((acc, row) => acc + Number(row[field] ?? 0), 0);

  const tasksPosted = sum(() => true, "n");
  const tasksByKind = { exclusive: sum((r) => r.kind === "exclusive", "n"), contest: sum((r) => r.kind === "contest", "n") };
  const paidTasks = sum((r) => r.state === "paid", "n");
  const usdgPaidTotal = sum((r) => r.state === "paid", "total");
  const refundedTasks = sum((r) => r.state === "refunded", "n");
  const usdgRefundedTotal = sum((r) => r.state === "refunded", "total");
  const expiredContests = sum((r) => r.state === "expired", "n");

  // ---- by mode: source vs deployed is only public for contests (public_terms); exclusive stays sealed.
  const contestTerms = (
    await db
      .prepare(`SELECT public_terms FROM tasks WHERE ${real} AND kind = 'contest' AND public_terms IS NOT NULL`)
      .bind(...bindReal)
      .all<{ public_terms: string }>()
  ).results;
  let modeSource = 0;
  let modeDeployed = 0;
  for (const row of contestTerms) {
    try {
      const kind = (JSON.parse(row.public_terms) as { target?: { kind?: string } }).target?.kind;
      if (kind === "fork") modeDeployed++;
      else if (kind === "source") modeSource++;
    } catch {
      // unparseable public terms: leave it out of the mode breakdown rather than guess
    }
  }
  const tasksByMode = { source: modeSource, deployed: modeDeployed, sealed: tasksPosted - modeSource - modeDeployed };

  // ---- attempts (exploits submitted / proven), people
  const attempts = await db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN a.outcome = 'condition-true' THEN 1 ELSE 0 END), 0) AS wins
                FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE ${realT}`)
    .bind(...bindReal)
    .first<{ n: number; wins: number }>();
  const people = await db
    .prepare(`SELECT COUNT(DISTINCT lower(requester)) AS requesters, COUNT(DISTINCT lower(worker)) AS workers FROM tasks WHERE ${real}`)
    .bind(...bindReal)
    .first<{ requesters: number; workers: number }>();

  // ---- on-chain payouts and refunds (every money figure links to its transaction)
  const paidRows = (
    await db
      .prepare(`SELECT id, bounty_usdg, release_tx, updated_at FROM tasks WHERE ${real} AND state = 'paid' AND release_tx IS NOT NULL ORDER BY updated_at DESC`)
      .bind(...bindReal)
      .all<{ id: string; bounty_usdg: string; release_tx: string; updated_at: number }>()
  ).results;
  const refundRows = (
    await db
      .prepare(`SELECT id, bounty_usdg, refund_tx, updated_at FROM tasks WHERE ${real} AND state = 'refunded' AND refund_tx IS NOT NULL ORDER BY updated_at DESC`)
      .bind(...bindReal)
      .all<{ id: string; bounty_usdg: string; refund_tx: string; updated_at: number }>()
  ).results;
  const payouts: TxRow[] = paidRows.map((row) => ({ taskId: row.id, usdg: usdg(Number(row.bounty_usdg)), tx: row.release_tx, txUrl: `${EXPLORER}/tx/${row.release_tx}`, at: row.updated_at }));
  const refunds: TxRow[] = refundRows.map((row) => ({ taskId: row.id, usdg: usdg(Number(row.bounty_usdg)), tx: row.refund_tx, txUrl: `${EXPLORER}/tx/${row.refund_tx}`, at: row.updated_at }));

  // ---- daily series (last 30 days) and the 7d/30d windows, assembled from per-day rows
  const postedByDay = await perDayCount(db, `SELECT strftime('%Y-%m-%d', created_at, 'unixepoch') AS day, COUNT(*) AS n FROM tasks WHERE ${real} GROUP BY day`, bindReal);
  const attemptsByDay = (
    await db
      .prepare(`SELECT strftime('%Y-%m-%d', a.created_at, 'unixepoch') AS day, COUNT(*) AS n,
                       COALESCE(SUM(CASE WHEN a.outcome = 'condition-true' THEN 1 ELSE 0 END), 0) AS wins
                  FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE ${realT} GROUP BY day`)
      .bind(...bindReal)
      .all<{ day: string; n: number; wins: number }>()
  ).results;
  const paidByDay = await perDaySum(db, `SELECT strftime('%Y-%m-%d', updated_at, 'unixepoch') AS day, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS total FROM tasks WHERE ${real} AND state = 'paid' GROUP BY day`, bindReal);
  const refundedByDay = await perDaySum(db, `SELECT strftime('%Y-%m-%d', updated_at, 'unixepoch') AS day, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS total FROM tasks WHERE ${real} AND state = 'refunded' GROUP BY day`, bindReal);

  const submittedByDay = new Map(attemptsByDay.map((row) => [row.day, Number(row.n ?? 0)]));
  const provenByDay = new Map(attemptsByDay.map((row) => [row.day, Number(row.wins ?? 0)]));
  const scanByDay = new Map((input.scanUsage?.days ?? []).map((row) => [row.day, scanTotals(row.counts)]));

  const days: string[] = [];
  for (let i = 0; i < 30; i++) days.push(day(nowSec - i * 86400));

  const daily: DailyRow[] = days.map((d) => ({
    day: d,
    tasksPosted: postedByDay.get(d) ?? 0,
    exploitsSubmitted: submittedByDay.get(d) ?? 0,
    exploitsProven: provenByDay.get(d) ?? 0,
    usdgPaid: usdg(paidByDay.get(d) ?? 0),
    usdgRefunded: usdg(refundedByDay.get(d) ?? 0),
    scans: input.scanUsage ? (scanByDay.get(d) ?? emptyScanTotals()) : null,
  }));

  const windowOf = (daysBack: number): Window => {
    const slice = days.slice(0, daysBack);
    const n = (map: Map<string, number>) => slice.reduce((acc, d) => acc + (map.get(d) ?? 0), 0);
    return {
      tasksPosted: n(postedByDay),
      exploitsSubmitted: n(submittedByDay),
      exploitsProven: n(provenByDay),
      usdgPaid: usdg(slice.reduce((acc, d) => acc + (paidByDay.get(d) ?? 0), 0)),
      usdgRefunded: usdg(slice.reduce((acc, d) => acc + (refundedByDay.get(d) ?? 0), 0)),
    };
  };

  // ---- scans section
  let scans: Metrics["scans"];
  if (input.scanUsage) {
    const scanNote =
      "Scans of a deployed contract by address. An address-check is a free scan by address; a partner-check uses a partner key; a paid-scan is an x402 scan; free-scans use a holder pass. Exploit-found is how many of all those found a working exploit. Numbers only; no address, IP, wallet or code is recorded.";
    const scanWindow = (daysBack: number): ScanTotals =>
      days.slice(0, daysBack).reduce((acc, d) => addScan(acc, scanByDay.get(d) ?? emptyScanTotals()), emptyScanTotals());
    scans = {
      available: true,
      note: scanNote,
      totals: scanTotals(input.scanUsage.totals),
      windows: { "7d": scanWindow(7), "30d": scanWindow(30) },
    };
  } else {
    scans = { available: false, note: "The scan API's usage counts could not be reached when these metrics were built." };
  }

  return {
    v: 1,
    asOf: nowSec,
    block: input.block,
    excludesInternalWallets: internal.length,
    explorer: EXPLORER,
    totals: {
      tasksPosted,
      tasksByKind,
      tasksByMode,
      exploitsSubmitted: Number(attempts?.n ?? 0),
      exploitsProven: Number(attempts?.wins ?? 0),
      paidTasks,
      usdgPaid: usdg(usdgPaidTotal),
      refundedTasks,
      usdgRefunded: usdg(usdgRefundedTotal),
      requesters: Number(people?.requesters ?? 0),
      workers: Number(people?.workers ?? 0),
    },
    windows: { "7d": windowOf(7), "30d": windowOf(30) },
    daily,
    defaultRates: {
      refundedShare: paidTasks + refundedTasks > 0 ? refundedTasks / (paidTasks + refundedTasks) : null,
      expiredContestShare: paidTasks + expiredContests > 0 ? expiredContests / (paidTasks + expiredContests) : null,
    },
    onChain: { payouts, refunds },
    scans,
  };
}

async function perDayCount(db: Db, sql: string, bind: unknown[]): Promise<Map<string, number>> {
  const rows = (await db.prepare(sql).bind(...bind).all<{ day: string; n: number }>()).results;
  return new Map(rows.map((row) => [row.day, Number(row.n ?? 0)]));
}

async function perDaySum(db: Db, sql: string, bind: unknown[]): Promise<Map<string, number>> {
  const rows = (await db.prepare(sql).bind(...bind).all<{ day: string; total: number }>()).results;
  return new Map(rows.map((row) => [row.day, Number(row.total ?? 0)]));
}

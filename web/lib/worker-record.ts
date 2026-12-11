// Public worker record, "check before you hire": per worker wallet, how many tasks it has attempted,
// how many exploits it has proven, what it has been paid, and when it was first and last active.
//
// Everything here is public already (worker address, verdict outcomes, bounty, release transactions,
// dates). Sealed task content is never read: only counts, outcomes and transaction hashes leave here.
// Tasks attempted and outcomes come from the attempts table (submissions that reached a signed
// verdict) and task_events (requests for exclusive tasks, contest submissions that stopped before a
// verdict). Payouts come from settled tasks.
import { getAddress, isAddress } from "viem";
import type { Db } from "./db";
import { EXPLORER } from "./task-view";
import { OUR_WORKERS, workerLabel } from "./workers";

export interface WorkerPayout {
  taskId: string;
  usdg: string;
  tx: string;
  txUrl: string;
  at: number;
}

export interface WorkerTask {
  taskId: string;
  /** The wallet's best outcome on this task: proven > submitted > failed > requested. */
  outcome: "proven" | "submitted" | "failed" | "requested";
}

export interface WorkerRecord {
  address: string;
  /** "Kestrel (Enclaus's own agent)" for our own worker, else "Outside worker". */
  label: string;
  /** True for a wallet Enclaus runs itself, so a reader does not mistake it for outside demand. */
  isOwn: boolean;
  tasksAttempted: number;
  exploitsSubmitted: number;
  exploitsProven: number;
  paidTasks: number;
  usdgEarned: string;
  firstActivity: number | null;
  lastActivity: number | null;
  payouts: WorkerPayout[];
  tasks: WorkerTask[];
}

/** One row on the board: the counts without the per-task lists. */
export type WorkerBoardRow = Omit<WorkerRecord, "payouts" | "tasks">;

const usdg = (value: number) => value.toFixed(2);

// Every engagement a wallet has with a task, as one stream: a verdict (with its outcome) from
// attempts, or a request / failed submission from task_events.
const STREAM = `
  SELECT lower(worker) AS wallet, task_id,
         CASE WHEN outcome = 'condition-true' THEN 'proven' ELSE 'submitted' END AS kind,
         created_at AS at
    FROM attempts
  UNION ALL
  SELECT wallet, task_id,
         CASE WHEN kind = 'request' THEN 'requested' ELSE 'failed' END AS kind,
         at
    FROM task_events`;

interface StreamAgg {
  wallet: string;
  tasks_attempted: number;
  submitted: number;
  proven: number;
  first_at: number;
  last_at: number;
}

interface PayoutAgg {
  wallet: string;
  paid_tasks: number;
  earned: number;
  last_paid: number;
}

/** Ranks the board: most proven first, then most paid, then most tasks attempted, then most recent. */
function rank(a: WorkerBoardRow, b: WorkerBoardRow): number {
  return (
    b.exploitsProven - a.exploitsProven ||
    b.paidTasks - a.paidTasks ||
    b.tasksAttempted - a.tasksAttempted ||
    (b.lastActivity ?? 0) - (a.lastActivity ?? 0)
  );
}

function boardRow(stream: StreamAgg | undefined, payout: PayoutAgg | undefined, wallet: string): WorkerBoardRow {
  const address = getAddress(wallet);
  const firsts = [stream?.first_at].filter((t): t is number => typeof t === "number");
  const lasts = [stream?.last_at, payout?.last_paid].filter((t): t is number => typeof t === "number");
  return {
    address,
    label: workerLabel(wallet),
    isOwn: Boolean(OUR_WORKERS[wallet]),
    tasksAttempted: Number(stream?.tasks_attempted ?? 0),
    exploitsSubmitted: Number(stream?.submitted ?? 0),
    exploitsProven: Number(stream?.proven ?? 0),
    paidTasks: Number(payout?.paid_tasks ?? 0),
    usdgEarned: usdg(Number(payout?.earned ?? 0)),
    firstActivity: firsts.length ? Math.min(...firsts) : null,
    lastActivity: lasts.length ? Math.max(...lasts) : null,
  };
}

/** Every wallet that has attempted a task or been paid, with its counts. Newest-and-best first. */
export async function workerBoard(db: Db): Promise<WorkerBoardRow[]> {
  const [streams, payouts] = await Promise.all([
    db
      .prepare(`SELECT wallet, COUNT(DISTINCT task_id) AS tasks_attempted,
                       SUM(CASE WHEN kind IN ('submitted', 'proven') THEN 1 ELSE 0 END) AS submitted,
                       SUM(CASE WHEN kind = 'proven' THEN 1 ELSE 0 END) AS proven,
                       MIN(at) AS first_at, MAX(at) AS last_at
                  FROM (${STREAM}) GROUP BY wallet`)
      .all<StreamAgg>(),
    db
      .prepare(`SELECT lower(worker) AS wallet, COUNT(*) AS paid_tasks, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS earned, MAX(updated_at) AS last_paid
                  FROM tasks WHERE state = 'paid' AND worker IS NOT NULL GROUP BY lower(worker)`)
      .all<PayoutAgg>(),
  ]);
  const streamBy = new Map(streams.results.map((row) => [row.wallet, row]));
  const payoutBy = new Map(payouts.results.map((row) => [row.wallet, row]));
  const wallets = new Set<string>([...streamBy.keys(), ...payoutBy.keys()]);
  return [...wallets].map((wallet) => boardRow(streamBy.get(wallet), payoutBy.get(wallet), wallet)).sort(rank);
}

const OUTCOME_RANK: Record<WorkerTask["outcome"], number> = { proven: 3, submitted: 2, failed: 1, requested: 0 };

/** One wallet's full record, with its payout transactions and the tasks it engaged (counts and
 *  outcomes only; no sealed content). `address` may be given in any case. Returns an empty record for
 *  a wallet with no activity. Throws for a value that is not an address. */
export async function workerRecord(db: Db, address: string): Promise<WorkerRecord> {
  if (!isAddress(address, { strict: false })) throw new Error("address must be 0x and 40 hex characters");
  const wallet = address.toLowerCase();

  const [streamAgg, payoutAgg, streamRows, payoutRows] = await Promise.all([
    db
      .prepare(`SELECT wallet, COUNT(DISTINCT task_id) AS tasks_attempted,
                       SUM(CASE WHEN kind IN ('submitted', 'proven') THEN 1 ELSE 0 END) AS submitted,
                       SUM(CASE WHEN kind = 'proven' THEN 1 ELSE 0 END) AS proven,
                       MIN(at) AS first_at, MAX(at) AS last_at
                  FROM (${STREAM}) WHERE wallet = ? GROUP BY wallet`)
      .bind(wallet)
      .first<StreamAgg>(),
    db
      .prepare(`SELECT lower(worker) AS wallet, COUNT(*) AS paid_tasks, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS earned, MAX(updated_at) AS last_paid
                  FROM tasks WHERE state = 'paid' AND worker IS NOT NULL AND lower(worker) = ? GROUP BY lower(worker)`)
      .bind(wallet)
      .first<PayoutAgg>(),
    db
      .prepare(`SELECT task_id, kind, at FROM (${STREAM}) WHERE wallet = ? ORDER BY at DESC`)
      .bind(wallet)
      .all<{ task_id: string; kind: WorkerTask["outcome"]; at: number }>(),
    db
      .prepare(`SELECT id, bounty_usdg, release_tx, updated_at FROM tasks WHERE state = 'paid' AND lower(worker) = ? AND release_tx IS NOT NULL ORDER BY updated_at DESC`)
      .bind(wallet)
      .all<{ id: string; bounty_usdg: string; release_tx: string; updated_at: number }>(),
  ]);

  // One row per task, keeping the wallet's best outcome and the latest time it engaged that task.
  const best = new Map<string, WorkerTask>();
  const latest = new Map<string, number>();
  for (const row of streamRows.results) {
    const seen = best.get(row.task_id);
    if (!seen || OUTCOME_RANK[row.kind] > OUTCOME_RANK[seen.outcome]) best.set(row.task_id, { taskId: row.task_id, outcome: row.kind });
    latest.set(row.task_id, Math.max(latest.get(row.task_id) ?? 0, row.at));
  }
  const tasks = [...best.values()].sort((a, b) => (latest.get(b.taskId) ?? 0) - (latest.get(a.taskId) ?? 0));

  const payouts: WorkerPayout[] = payoutRows.results.map((row) => ({
    taskId: row.id,
    usdg: usdg(Number(row.bounty_usdg)),
    tx: row.release_tx,
    txUrl: `${EXPLORER}/tx/${row.release_tx}`,
    at: row.updated_at,
  }));

  return { ...boardRow(streamAgg ?? undefined, payoutAgg ?? undefined, wallet), payouts, tasks };
}

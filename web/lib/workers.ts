// Paid workers and payouts, from settled tasks only. Shared by the Workers page and the dashboard.
// Everything here is public already (worker address, bounty, release transaction).
import type { Db } from "./db";

export const EXPLORER = "https://robinhoodchain.blockscout.com";

/** Workers run by Enclaus itself, named so nobody mistakes our own agent for outside demand. */
export const OUR_WORKERS: Record<string, string> = { "0x24e4e84da7f9efe14abdbbf16daf38a860a64c5a": "Kestrel (Enclaus's own agent)" };

export const workerLabel = (address: string) => OUR_WORKERS[address.toLowerCase()] ?? "Outside worker";

export interface Payout {
  id: string;
  public_summary: string;
  bounty_usdg: string;
  worker: string;
  release_tx: string;
  updated_at: number;
}

export interface PayoutSummary {
  paidTasks: number;
  paidUsdg: number;
  outsideWorkers: number;
  lastPaidAt: number | null;
  recent: Payout[];
}

/** Counts every paid task (our own agent included, labelled as such) and the latest payouts. */
export async function payoutSummary(db: Db, recentCount = 5): Promise<PayoutSummary> {
  const [totals, workers, recent] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS total, MAX(updated_at) AS last FROM tasks WHERE state = 'paid'").first<{ n: number; total: number; last: number | null }>(),
    db.prepare("SELECT DISTINCT lower(worker) AS worker FROM tasks WHERE state = 'paid' AND worker IS NOT NULL").all<{ worker: string }>(),
    db
      .prepare("SELECT id, public_summary, bounty_usdg, worker, release_tx, updated_at FROM tasks WHERE state = 'paid' AND worker IS NOT NULL ORDER BY updated_at DESC LIMIT ?")
      .bind(recentCount)
      .all<Payout>(),
  ]);
  return {
    paidTasks: totals?.n ?? 0,
    paidUsdg: totals?.total ?? 0,
    outsideWorkers: workers.results.filter((row) => !OUR_WORKERS[row.worker]).length,
    lastPaidAt: totals?.last ?? null,
    recent: recent.results,
  };
}

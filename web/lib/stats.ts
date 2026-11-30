// Public market statistics, from the tasks table only. Everything here is already public per task
// (state, bounty, dates, transaction hashes); nothing sealed is read. Tasks where the requester or the
// worker is one of our own test wallets (INTERNAL_WALLETS) are left out, so tests do not inflate it.
// Results are kept for 5 minutes per server instance.
import type { Db } from "./db";
import { optionalEnv } from "./env";

export interface MarketStats {
  generatedAt: number;
  excludesInternalWallets: number;
  tasks: { posted: number; open: number; locked: number; paid: number; closedUnpaid: number };
  money: { lockedUsdg: string; paidUsdg: string; averageBountyUsdg: string | null };
  work: { exploitsSubmitted: number; conditionTrueShare: number | null; attemptsPerPaidTask: number | null };
  people: { requesters: number; workers: number };
  speed: { medianLockToPayoutHours: number | null };
  recentPayouts: { id: string; bountyUsdg: string; paidAt: number; releaseTx: string }[];
}

const TTL_MS = 5 * 60 * 1000;
let cached: { at: number; key: string; stats: MarketStats } | undefined;

const LOCKED = ["working", "checking", "exhausted"];
const usdg = (value: number) => value.toFixed(2);

export async function marketStats(db: Db): Promise<MarketStats> {
  const internal = optionalEnv("INTERNAL_WALLETS").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const key = internal.join(",");
  if (cached && cached.key === key && Date.now() - cached.at < TTL_MS) return cached.stats;

  // "Real" tasks: published, and neither side is one of our test wallets.
  const marks = internal.map(() => "?").join(",");
  const real = internal.length
    ? `state <> 'draft' AND lower(requester) NOT IN (${marks}) AND (worker IS NULL OR lower(worker) NOT IN (${marks}))`
    : "state <> 'draft'";
  const bind = internal.length ? [...internal, ...internal] : [];
  const all = async <T>(sql: string) => (await db.prepare(sql).bind(...bind).all<T>()).results;

  const byState = await all<{ state: string; n: number; total: number }>(
    `SELECT state, COUNT(*) AS n, COALESCE(SUM(CAST(bounty_usdg AS REAL)), 0) AS total FROM tasks WHERE ${real} GROUP BY state`,
  );
  const count = (states: string[]) => byState.filter((row) => states.includes(row.state)).reduce((sum, row) => sum + row.n, 0);
  const total = (states: string[]) => byState.filter((row) => states.includes(row.state)).reduce((sum, row) => sum + row.total, 0);
  const posted = byState.reduce((sum, row) => sum + row.n, 0);
  const allBounties = byState.reduce((sum, row) => sum + row.total, 0);

  const [attempts] = await all<{ n: number; wins: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN a.outcome = 'condition-true' THEN 1 ELSE 0 END), 0) AS wins
       FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE ${real.replace(/\b(state|requester|worker)\b/g, "t.$1")}`,
  );
  const [people] = await all<{ requesters: number; workers: number }>(
    `SELECT COUNT(DISTINCT lower(requester)) AS requesters, COUNT(DISTINCT lower(worker)) AS workers FROM tasks WHERE ${real}`,
  );
  const paidRows = await all<{ id: string; bounty_usdg: string; updated_at: number; release_tx: string; attempts_used: number; agreement_expires_at: number | null; deadline_hours: number }>(
    `SELECT id, bounty_usdg, updated_at, release_tx, attempts_used, agreement_expires_at, deadline_hours FROM tasks WHERE ${real} AND state = 'paid' ORDER BY updated_at DESC`,
  );

  // Lock time is not stored on its own: the agreement expires `deadline_hours` after the lock was
  // prepared, so expiry minus the deadline gives it to within the minutes between prepare and send.
  const durations = paidRows
    .filter((row) => row.agreement_expires_at)
    .map((row) => (row.updated_at - (row.agreement_expires_at! - row.deadline_hours * 3600)) / 3600)
    .filter((hours) => hours >= 0)
    .sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor((durations.length - 1) / 2)] : null;

  const stats: MarketStats = {
    generatedAt: Math.floor(Date.now() / 1000),
    excludesInternalWallets: internal.length,
    tasks: { posted, open: count(["open", "requested"]), locked: count(LOCKED), paid: count(["paid"]), closedUnpaid: count(["refunded", "cancelled"]) },
    money: { lockedUsdg: usdg(total(LOCKED)), paidUsdg: usdg(total(["paid"])), averageBountyUsdg: posted ? usdg(allBounties / posted) : null },
    work: {
      exploitsSubmitted: attempts?.n ?? 0,
      conditionTrueShare: attempts?.n ? attempts.wins / attempts.n : null,
      attemptsPerPaidTask: paidRows.length ? paidRows.reduce((sum, row) => sum + row.attempts_used, 0) / paidRows.length : null,
    },
    people: { requesters: people?.requesters ?? 0, workers: people?.workers ?? 0 },
    speed: { medianLockToPayoutHours: median === null ? null : Math.round(median * 10) / 10 },
    recentPayouts: paidRows.slice(0, 10).map((row) => ({ id: row.id, bountyUsdg: row.bounty_usdg, paidAt: row.updated_at, releaseTx: row.release_tx })),
  };
  cached = { at: Date.now(), key, stats };
  return stats;
}

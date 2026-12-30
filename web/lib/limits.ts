// Limits that keep one wallet from crowding out everyone else, and the enclave's cost bounded,
// before the app is open to the public. All counted in D1; nothing here holds money.
//
//   post     at most 3 unfinished tasks per requester, and 10 new tasks per 24 hours
//   request  at most 5 tasks a worker holds at once (asked for, working or being checked)
//   submit   at most 10 submissions per worker per hour (each wakes and uses the enclave), and in an
//            open contest at most 5 per wallet per task per UTC day
//   retest   at most 10 retests per requester per 24 hours, whatever their result (lib/retests.ts)
//   enclave  at most ENCLAVE_STARTS_PER_DAY starts per UTC day (default 30, ~$1/day at most)

import type { Db } from "./db";

export const LIMITS = {
  openTasksPerRequester: 3,
  postsPerDay: 10,
  heldTasksPerWorker: 5,
  submitsPerHour: 10,
  contestSubmitsPerDay: 5,
  retestsPerDay: 10,
  enclaveStartsPerDay: 30,
} as const;

export class LimitError extends Error {}

/** Counts `kind` events for `wallet` since `sinceSec`. */
async function countEvents(db: Db, wallet: string, kind: string, sinceSec: number): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE wallet = ? AND kind = ? AND at >= ?").bind(wallet, kind, sinceSec).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Records one `kind` event for `wallet` if fewer than `max` happened in the last `windowSec`;
 * otherwise throws LimitError with `message`. Prunes rows older than a day for this kind.
 */
export async function takeSlot(db: Db, wallet: string, kind: string, windowSec: number, max: number, message: string, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
  const key = wallet.toLowerCase();
  if ((await countEvents(db, key, kind, nowSec - windowSec)) >= max) throw new LimitError(message);
  await db.prepare("INSERT INTO rate_events (wallet, kind, at) VALUES (?, ?, ?)").bind(key, kind, nowSec).run();
  await db.prepare("DELETE FROM rate_events WHERE kind = ? AND at < ?").bind(kind, nowSec - 2 * 86_400).run();
}

/**
 * Open contests: at most 5 submissions per wallet per task per UTC day. Counts the attempts table and
 * the submissions that stopped before a verdict (task_events), so failing ones cannot be repeated
 * without limit.
 */
export async function checkContestSubmitLimits(db: Db, taskId: string, worker: string, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
  const dayStart = nowSec - (nowSec % 86_400);
  const wallet = worker.toLowerCase();
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM attempts WHERE task_id = ?1 AND lower(worker) = ?2 AND created_at >= ?3)
            + (SELECT COUNT(*) FROM task_events WHERE task_id = ?1 AND wallet = ?2 AND kind = 'submit-failed' AND at >= ?3) AS n`,
    )
    .bind(taskId, wallet, dayStart)
    .first<{ n: number }>();
  if (Number(row?.n ?? 0) >= LIMITS.contestSubmitsPerDay) {
    throw new LimitError(`at most ${LIMITS.contestSubmitsPerDay} submissions per wallet per contest per UTC day; your attempt was not used`);
  }
}

/** Before a new task: unfinished-task cap, then the daily post cap. */
export async function checkPostLimits(db: Db, requester: string): Promise<void> {
  const open = await db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE lower(requester) = ? AND state NOT IN ('paid', 'refunded', 'cancelled', 'exhausted')")
    .bind(requester.toLowerCase())
    .first<{ n: number }>();
  if (Number(open?.n ?? 0) >= LIMITS.openTasksPerRequester) {
    throw new LimitError(`you already have ${LIMITS.openTasksPerRequester} unfinished tasks; finish, cancel or refund one first`);
  }
  await takeSlot(db, requester, "post", 86_400, LIMITS.postsPerDay, `at most ${LIMITS.postsPerDay} new tasks per 24 hours`);
}

/** Before a worker asks for a task: how many it already holds. */
export async function checkRequestLimits(db: Db, worker: string): Promise<void> {
  const held = await db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE lower(worker) = ? AND state IN ('requested', 'working', 'checking')")
    .bind(worker.toLowerCase())
    .first<{ n: number }>();
  if (Number(held?.n ?? 0) >= LIMITS.heldTasksPerWorker) {
    throw new LimitError(`you already hold ${LIMITS.heldTasksPerWorker} tasks; finish one before asking for more`);
  }
}

/** Before a submission reaches the enclave. */
export function checkSubmitLimits(db: Db, worker: string): Promise<void> {
  return takeSlot(db, worker, "submit", 3_600, LIMITS.submitsPerHour, `at most ${LIMITS.submitsPerHour} submissions per hour; your attempt was not used`);
}

/** Before a retest reaches the enclave. */
export function checkRetestLimits(db: Db, requester: string): Promise<void> {
  return takeSlot(db, requester, "retest", 86_400, LIMITS.retestsPerDay, `at most ${LIMITS.retestsPerDay} retests per 24 hours; nothing was used`);
}

/** Before the app starts the enclave: a daily cap on starts, so cost stays bounded whatever happens. */
export function checkEnclaveStart(db: Db, perDay: number = LIMITS.enclaveStartsPerDay): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const dayStart = nowSec - (nowSec % 86_400);
  return takeSlot(db, "*", "enclave-start", nowSec - dayStart + 1, perDay, "the arbiter's daily start budget is used up; it resets at 00:00 UTC", nowSec);
}

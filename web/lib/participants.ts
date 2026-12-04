// Who took part in a task, counted from the attempts table (submissions that reached a signed verdict)
// and task_events (requests for exclusive tasks, contest submissions that stopped before a verdict).
// Counts only: wallets that merely asked or failed are not listed by address anywhere.
//
// Tasks from before migration 0011 have no task_events rows, so their counts cover verdicts only
// (plus the worker an exclusive task ended with). `since` says from when the full record exists.
import type { Db, TaskRow } from "./db";

export type TaskEventKind = "request" | "submit-failed";

export interface Participation {
  /** Distinct wallets that submitted (verdict or failed). */
  submitters: number;
  /** Submissions with a signed verdict. */
  verdicts: number;
  /** Contest submissions that stopped before a verdict. */
  failed: number;
  /** Distinct wallets that asked for an exclusive task. */
  requesters: number;
}

export const EMPTY: Participation = { submitters: 0, verdicts: 0, failed: 0, requesters: 0 };

const DETAIL_MAX = 300;

/** Records one event. Never throws: a missed log line must not fail the request that caused it. */
export async function recordTaskEvent(db: Db, event: { taskId: string; wallet: string; kind: TaskEventKind; attempt?: number; detail?: string }, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
  try {
    await db
      .prepare("INSERT INTO task_events (task_id, wallet, kind, attempt, detail, at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(event.taskId, event.wallet.toLowerCase(), event.kind, event.attempt ?? null, event.detail ? event.detail.slice(0, DETAIL_MAX) : null, nowSec)
      .run();
  } catch {
    // ignored on purpose (see above)
  }
}

interface CountRow {
  task_id: string;
  submitters: number;
  verdicts: number;
  failed: number;
  requesters: number;
}

// One grouped query: every submission (verdict or failed) and every request, per task.
const COUNT_SQL = (where: string) => `
  SELECT task_id,
         COUNT(DISTINCT CASE WHEN kind IN ('verdict', 'submit-failed') THEN wallet END) AS submitters,
         SUM(CASE WHEN kind = 'verdict' THEN 1 ELSE 0 END) AS verdicts,
         SUM(CASE WHEN kind = 'submit-failed' THEN 1 ELSE 0 END) AS failed,
         COUNT(DISTINCT CASE WHEN kind = 'request' THEN wallet END) AS requesters
  FROM (
    SELECT task_id, lower(worker) AS wallet, 'verdict' AS kind FROM attempts ${where}
    UNION ALL
    SELECT task_id, wallet, kind FROM task_events ${where}
  )
  GROUP BY task_id`;

const fromRow = (row: CountRow): Participation => ({
  submitters: Number(row.submitters ?? 0),
  verdicts: Number(row.verdicts ?? 0),
  failed: Number(row.failed ?? 0),
  requesters: Number(row.requesters ?? 0),
});

/** Counts for one task. */
export async function participationOf(db: Db, taskId: string): Promise<Participation> {
  const row = await db.prepare(COUNT_SQL("WHERE task_id = ?1")).bind(taskId).first<CountRow>();
  return row ? fromRow(row) : EMPTY;
}

/** Counts for every task that has any, keyed by task id. */
export async function participationByTask(db: Db): Promise<Map<string, Participation>> {
  const rows = (await db.prepare(COUNT_SQL("")).all<CountRow>()).results;
  return new Map(rows.map((row) => [row.task_id, fromRow(row)]));
}

/**
 * The counts with old tasks filled in: an exclusive task that got as far as an approved worker had at
 * least one wallet asking, even if the request came before task_events existed. Pure.
 */
export function withLegacy(task: Pick<TaskRow, "kind" | "worker">, counts: Participation): Participation {
  if (task.kind === "exclusive" && task.worker && counts.requesters === 0) return { ...counts, requesters: 1 };
  return counts;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One short line for lists and the task page. Pure. */
export function participationText(kind: TaskRow["kind"], counts: Participation): string {
  if (kind === "contest") {
    if (counts.submitters === 0) return "No entries";
    const parts = [plural(counts.submitters, "wallet entered", "wallets entered"), plural(counts.verdicts, "verdict", "verdicts")];
    if (counts.failed) parts.push(`${counts.failed} stopped before a verdict`);
    return parts.join(" · ");
  }
  if (counts.requesters === 0) return "Nobody asked";
  const parts = [plural(counts.requesters, "wallet asked", "wallets asked")];
  if (counts.verdicts) parts.push(plural(counts.verdicts, "attempt checked", "attempts checked"));
  return parts.join(" · ");
}

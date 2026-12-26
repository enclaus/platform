// Boxes sealed to a person (the requester's and the worker's copies of the terms, and the verdict
// details), as opposed to the arbiter's copy and the exploits (docs/plan-pq-v3.md, Part 1):
//   - retention: deleted 30 days after a task is paid or refunded (owner's decision, 2026-12-15;
//     stated on /docs/privacy). That limits what our database holds from then on; copies taken
//     earlier (a breach, a backup, the person's own) are not affected.
//   - re-seal: a requester whose copy was sealed to an older key (v1, or v2 from the signature alone)
//     can replace it with one sealed to their v3 key while the task is live.
// The arbiter's terms copy is never touched here: checks, payouts and the public proof rely on it.

import { recipientIdOf } from "@enclaus/core";
import { type BoxRow, type Db, type TaskRow, addBox } from "./db";

export const PERSON_BOX_RETENTION_DAYS = 30;
const DAY = 24 * 60 * 60;


/**
 * Deletes person-sealed boxes of tasks that were paid or refunded at least 30 days ago. A finished
 * task is never updated again (trigger tasks_final_states_are_final), so updated_at is when it
 * finished. At most `limit` rows per run; the cron runs again. Returns how many were deleted.
 */
export async function pruneFinishedPersonBoxes(db: Db, nowSeconds = Math.floor(Date.now() / 1000), limit = 500): Promise<number> {
  const cutoff = nowSeconds - PERSON_BOX_RETENTION_DAYS * DAY;
  const result = await db
    .prepare(
      `DELETE FROM boxes WHERE rowid IN (
         SELECT b.rowid FROM boxes b JOIN tasks t ON t.id = b.task_id
         WHERE t.state IN ('paid', 'refunded') AND t.updated_at <= ?
           -- person-sealed: NULL holder = an older terms box that is not the arbiter's copy (migration 0013)
           AND b.kind IN ('terms', 'verdict-details') AND (b.holder IS NULL OR b.holder IN ('requester', 'worker'))
         LIMIT ?
       )`,
    )
    .bind(cutoff, limit)
    .run();
  return result.meta.changes;
}

/** States in which the requester may replace their own terms copy (live, not final). */
const RESEALABLE = new Set(["draft", "open", "requested", "working", "checking", "exhausted"]);

/**
 * Replaces the requester's own terms copy (`replacesId`) with `box`, sealed to their v3 key. Refuses
 * the arbiter's copy and the worker's copy. The server cannot check what is inside (it holds no key):
 * a wrong box only costs the requester their own reading, never the arbiter's check.
 */
export async function replaceRequesterTerms(db: Db, task: TaskRow, box: { id: string; to: string; body: string }, replacesId: string): Promise<void> {
  if (task.kind !== "exclusive") throw new PersonBoxError(409, "contest terms are public; there is nothing to re-seal");
  if (!RESEALABLE.has(task.state)) throw new PersonBoxError(409, `the task is ${task.state}; a finished task's copies are not re-sealed`);
  const terms = (await db.prepare("SELECT rowid AS position, * FROM boxes WHERE task_id = ? AND kind = 'terms' ORDER BY rowid").bind(task.id).all<BoxRow & { position: number }>()).results;
  const old = terms.find((row) => row.id === replacesId);
  if (!old) throw new PersonBoxError(404, "replaces: no such terms box on this task");
  if (old.holder === "arbiter" || old.holder === "worker" || old.position === terms[0].position) throw new PersonBoxError(403, "replaces must be your own copy of the terms");
  const workerIds = await Promise.all([task.worker_key, task.worker_key_v2].filter((key): key is string => Boolean(key)).map((key) => recipientIdOf(key)));
  if (workerIds.includes(old.recipient)) throw new PersonBoxError(403, "replaces must be your own copy of the terms, not the worker's");
  if (terms.some((row) => row.recipient === box.to)) throw new PersonBoxError(409, "a copy is already sealed to that key");
  await addBox(db, { id: box.id, task_id: task.id, kind: "terms", attempt: null, recipient: box.to, body: box.body, holder: "requester" });
  await db.prepare("DELETE FROM boxes WHERE id = ? AND task_id = ? AND kind = 'terms'").bind(old.id, task.id).run();
}

export class PersonBoxError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Settlement from the app's side. The arbiter holds the only key Bull accepts an attest from, so the
// app asks it to settle: the arbiter re-reads the lock transaction, checks the agreement commits to
// the terms it judged, then sends attest and release. The task becomes "paid" only after that.
// Failures leave the task in "checking" with its winning attempt, ready for a retry.

import type { Db, TaskRow } from "./db";
import { applyEvent, getTask } from "./db";
import { arbiterFetch } from "./api";
import { STARTING_MESSAGE, wakeArbiter } from "./enclave";
import { appEnv } from "./env";

export interface SettleOutcome {
  task: TaskRow;
  /** Set when the release did not happen yet; the task is still "checking". */
  pending?: string;
}

export async function settleTask(db: Db, id: string): Promise<SettleOutcome> {
  const task = await getTask(db, id);
  if (!task) throw new Error("no such task");
  if (task.state === "paid") return { task };
  if (task.state !== "checking" || task.winning_attempt === null || !task.agreement_id || !task.lock_tx) {
    return { task, pending: "this task has no condition-true verdict waiting to be paid" };
  }
  // Only the enclave holds the key Bull accepts; if it is stopped, start it and retry later.
  const awake = await wakeArbiter(appEnv(), db).catch((error: Error) => error);
  if (awake instanceof Error) return { task, pending: awake.message };
  if (!awake) return { task, pending: STARTING_MESSAGE };
  const response = await arbiterFetch("/attest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId: id, attempt: task.winning_attempt, agreementId: task.agreement_id, lockTxHash: task.lock_tx }),
  });
  if (!response) return { task, pending: "the arbiter is not reachable; payment will be retried" };
  const body = (await response.json().catch(() => ({}))) as { releaseTx?: string; error?: string };
  if (!response.ok || !body.releaseTx) return { task, pending: `payment not sent yet: ${body.error ?? response.status}` };
  const paid = await applyEvent(db, id, "conditionTrue", { release_tx: body.releaseTx });
  return { task: paid };
}

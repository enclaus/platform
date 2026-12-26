// One arbiter check of an open-contest attempt, and the record it leaves. Shared by
// POST /api/tasks/:id/submit and the cron's recovery of a check whose answer never came back
// (tidyContests in lib/contest-payout.ts).
//
// Why recovery exists: the arbiter signs a verdict, and remembers a win for payout, the moment its
// check ends; the app records it only when the answer reaches it. A check that outlasts the request
// (the fetch gives up after 120 s, and a cold compile alone may take 180 s) or a request that dies
// mid-check would otherwise drop a signed win and hand the contest to the next wallet. So the sealed
// exploit is kept (arbiter_state "contest-pending:<id>") before the arbiter is asked; while the answer
// is missing the contest stays "checking", and the cron asks the arbiter again for the same attempt
// and wallet. The re-check is deterministic (a fork pinned to a block, or a fresh chain built from
// source) and returns a freshly signed verdict, which is what gets recorded: nothing is ever recorded
// or paid without the arbiter's signature.
//
// No Next.js imports here: the scheduled handler (worker.ts) uses this module too.

import { type AnySealedBox, type Verdict, boxHashAny, verdictFromJson } from "@enclaus/core";
import type { Address } from "viem";
import { type Db, type TaskRow, applyEvent, findArbiterTerms } from "./db";
import { type Attestation, type Env, arbiterRequest } from "./enclave";
import { checkVerdictSignatures } from "./verdict-signatures";

/** What the submit route keeps before asking the arbiter, so the cron can ask again. */
export interface PendingCheck {
  attempt: number;
  worker: Address;
  exploit: AnySealedBox;
  exploitId: string;
  /** Re-checks by the cron that got no answer from an awake arbiter. */
  tries: number;
}

export type CheckOutcome =
  /** A signed verdict that names this contest, attempt and wallet, verified against the arbiter's signer. */
  | { kind: "verdict"; verdict: Verdict; verdictJson: unknown; signature: string; pqSignature: string | null; details: { id: string; box: AnySealedBox } }
  /** The arbiter answered without a verdict that could be recorded (bad box, wrong signature, other terms). */
  | { kind: "refused"; status: number; message: string }
  /** No usable answer: the arbiter may still have judged the attempt, so ask it again later. */
  | { kind: "no-answer"; reason: string };

/** The cron allows a re-check longer than a request may wait. */
export const RECHECK_TIMEOUT_MS = 300_000;
/** Shown to the submitting wallet when the answer is missing; the cron re-checks the same attempt. */
export const HELD_MESSAGE =
  "the arbiter's answer did not come back in time. Your attempt is kept and the contest stays closed while the same exploit is checked again automatically, usually within 20 minutes; watch the contest page for the result and do not submit again";

const pendingKey = (taskId: string) => `contest-pending:${taskId}`;

export async function savePendingCheck(db: Db, taskId: string, pending: PendingCheck): Promise<void> {
  await db
    .prepare("INSERT INTO arbiter_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(pendingKey(taskId), JSON.stringify(pending), Math.floor(Date.now() / 1000))
    .run();
}

export async function readPendingCheck(db: Db, taskId: string): Promise<PendingCheck | null> {
  const row = await db.prepare("SELECT value FROM arbiter_state WHERE key = ?").bind(pendingKey(taskId)).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as PendingCheck;
  } catch {
    return null;
  }
}

export async function clearPendingCheck(db: Db, taskId: string): Promise<void> {
  await db.prepare("DELETE FROM arbiter_state WHERE key = ?").bind(pendingKey(taskId)).run();
}

/** Asks the arbiter to check one contest attempt. Never throws for an arbiter problem: see CheckOutcome. */
export async function askArbiter(
  env: Env,
  db: Db,
  task: Pick<TaskRow, "id" | "commitment">,
  arbiter: Attestation,
  pending: Pick<PendingCheck, "attempt" | "worker" | "exploit">,
  timeoutMs?: number,
): Promise<CheckOutcome> {
  const terms = await findArbiterTerms(db, task.id, arbiter);
  if (!terms) return { kind: "refused", status: 409, message: "the arbiter's key changed since this contest was sealed; it must be posted again" };

  const response = await arbiterRequest(
    env,
    "/check",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id, attempt: pending.attempt, worker: pending.worker, terms: JSON.parse(terms.body), exploit: pending.exploit }),
    },
    timeoutMs,
  );
  if (!response) return { kind: "no-answer", reason: "the arbiter did not answer in time" };
  const result = (await response.json().catch(() => null)) as { verdict?: unknown; signature?: string; pqSignature?: string; details?: unknown; error?: string } | null;
  // A 4xx is the arbiter turning the request down before judging (bad box, attempt out of range).
  // A 5xx may come from the gateway in front of the enclave while the check still runs, or from a
  // failure after the verdict was signed, so it is treated as no answer and asked again.
  if (!response.ok) {
    if (response.status >= 400 && response.status < 500) {
      return { kind: "refused", status: response.status === 400 ? 400 : 502, message: `the arbiter refused the submission: ${result?.error ?? response.status}` };
    }
    return { kind: "no-answer", reason: `the arbiter answered ${response.status}` };
  }
  if (!result?.verdict || typeof result.signature !== "string") return { kind: "no-answer", reason: "the arbiter's answer was cut off" };

  let verdict: Verdict;
  try {
    verdict = verdictFromJson(result.verdict as Parameters<typeof verdictFromJson>[0]);
  } catch {
    return { kind: "refused", status: 502, message: "the arbiter's verdict could not be read; nothing was recorded" };
  }
  const signed =
    verdict.taskId === task.id && verdict.attempt === pending.attempt && verdict.worker?.toLowerCase() === pending.worker.toLowerCase()
      ? await checkVerdictSignatures(verdict, result.signature, result.pqSignature, arbiter)
      : false;
  if (!signed) return { kind: "refused", status: 502, message: "the verdict signature does not match the arbiter; nothing was recorded" };
  if (verdict.commitment.toLowerCase() !== task.commitment.toLowerCase()) {
    return { kind: "refused", status: 409, message: "the sealed terms do not match the contest's commitment; this contest cannot pay out" };
  }
  const details = await detailsBox(result.details);
  if (!details) return { kind: "no-answer", reason: "the arbiter's answer had no readable details" };
  return { kind: "verdict", verdict, verdictJson: result.verdict, signature: result.signature, pqSignature: signed.pqSignature, details };
}

/**
 * Records a verified verdict: the exploit and details boxes, the attempt, then the contest's next
 * state ("won" for the submitting wallet, or back to "open"). Safe to run again after a partial
 * write: boxes already stored are skipped. Clears the pending check.
 */
export async function recordContestVerdict(db: Db, taskId: string, pending: Pick<PendingCheck, "attempt" | "worker" | "exploit" | "exploitId">, outcome: Extract<CheckOutcome, { kind: "verdict" }>, nowSec = Math.floor(Date.now() / 1000)): Promise<TaskRow> {
  await addBoxOnce(db, { id: pending.exploitId, task_id: taskId, kind: "exploit", attempt: pending.attempt, recipient: pending.exploit.to, body: JSON.stringify(pending.exploit) });
  await addBoxOnce(db, { id: outcome.details.id, task_id: taskId, kind: "verdict-details", attempt: pending.attempt, recipient: outcome.details.box.to, body: JSON.stringify(outcome.details.box) });
  await db
    .prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, verdict_json, signature, pq_signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(taskId, pending.attempt, pending.worker, outcome.verdict.outcome, JSON.stringify(outcome.verdictJson), outcome.signature, outcome.pqSignature ?? null, nowSec)
    .run();
  // A miss (or an invalid exploit) puts the contest straight back on the market for everyone. A win
  // fixes the winner and attempt; the cron locks the bounty for this wallet and the arbiter releases it.
  const after =
    outcome.verdict.outcome === "condition-true"
      ? await applyEvent(db, taskId, "win", { worker: pending.worker, winning_attempt: pending.attempt, won_at: nowSec })
      : await applyEvent(db, taskId, "conditionFalse");
  await clearPendingCheck(db, taskId);
  return after;
}

async function addBoxOnce(db: Db, box: { id: string; task_id: string; kind: "exploit" | "verdict-details"; attempt: number; recipient: string; body: string }) {
  const stored = await db.prepare("SELECT id FROM boxes WHERE id = ?").bind(box.id).first<{ id: string }>();
  if (stored) return;
  await db
    .prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, holder, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    // The exploit is sealed to the arbiter; the details to the requester (person-sealed, lib/retention.ts).
    .bind(box.id, box.task_id, box.kind, box.attempt, box.recipient, box.body, box.kind === "exploit" ? "arbiter" : "requester", Math.floor(Date.now() / 1000))
    .run();
}

/** The requester's sealed copy of the check details; the same shape rules as lib/api.ts checkBoxShape. */
async function detailsBox(value: unknown): Promise<{ id: string; box: AnySealedBox } | null> {
  const box = value as AnySealedBox;
  const hex = (field: unknown, bytes?: number) => typeof field === "string" && /^[0-9a-f]+$/.test(field) && (bytes === undefined || field.length === bytes * 2);
  const v1 = box?.v === 1 && box.alg === "X25519-HKDF-SHA256-AES256GCM" && hex(box.epk, 32);
  const v2 = box?.v === 2 && box.alg === "XWING-HKDF-SHA256-AES256GCM" && hex(box.kem, 1120);
  if (!box || !(v1 || v2) || !hex(box.to, 32) || !hex(box.nonce, 12) || !hex(box.ct) || box.ct.length > 1_000_000) return null;
  return { id: await boxHashAny(box), box };
}

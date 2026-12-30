// After a paid task: the requester gets the winning exploit and may retest fixes with it
// (docs/plan-retest.md). The arbiter decides who may have what, from its own payment record and the
// sealed terms; the app asks, checks both signatures and keeps the sealed answers.
//
//   exploit_copies  the exploit, sealed to the requester; deleted 30 days after payment
//   retests         signed results; their sealed details are cleared 30 days after each retest
//
// The fixed code goes to the arbiter as a sealed box and is not stored.

import { type AnySealedBox, type Retest, retestFromJson, verifyRetest, verifyRetestPq } from "@enclaus/core";
import type { Hex } from "viem";
import { type Db, type TaskRow, ConflictError, boxesOf, findArbiterTerms } from "./db";
import { RETESTS_INCLUDED, RETEST_DAYS, type RetestView, nextRetestNumber, retestWindowEnds, retestsLeft } from "./retest-rules";
import type { VerdictSigner } from "./verdict-signatures";

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class RetestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Sends one request to the arbiter; null when it cannot be reached or did not answer in time. */
export type AskArbiter = (path: "/deliver" | "/retest", body: unknown) => Promise<Response | null>;
export type RetestArbiter = VerdictSigner & { sealingPublicKey: string; sealingPublicKeyV2?: string | null };

interface RetestRow {
  number: number;
  result: RetestView["result"];
  retest_json: string;
  signature: string;
  pq_signature: string | null;
  details: string | null;
  created_at: number;
}

export async function retestRows(db: Db, taskId: string): Promise<RetestRow[]> {
  return (await db.prepare("SELECT number, result, retest_json, signature, pq_signature, details, created_at FROM retests WHERE task_id = ? ORDER BY number").bind(taskId).all<RetestRow>()).results;
}

export const retestView = (row: RetestRow): RetestView => ({ number: row.number, result: row.result, createdAt: row.created_at });

/** Throws unless this task's exploit can still be handed over and retested. */
export function requireRetestWindow(task: TaskRow, now = nowSeconds()): void {
  if (task.kind !== "exclusive" || task.deliver_exploit !== 1) throw new RetestError(409, "this task does not hand over its exploit");
  if (task.state !== "paid" || task.winning_attempt === null) throw new RetestError(409, "the exploit is handed over after the worker is paid");
  if (now >= retestWindowEnds(task.updated_at)) throw new RetestError(410, `the exploit and retests are available for ${RETEST_DAYS} days after payment; that time is over`);
}

/** Throws unless `number` is the next retest and one is left. Returns nothing used. */
export async function requireRetestLeft(db: Db, taskId: string, number: unknown): Promise<number> {
  const done = await retestRows(db, taskId);
  if (retestsLeft(done) === 0) throw new RetestError(409, `the ${RETESTS_INCLUDED} retests of this task are used`);
  const next = nextRetestNumber(done);
  if (number !== next) throw new RetestError(409, `the next retest number is ${next}: seal the fix to "fix:${taskId}:${next}" and send it again (nothing was used)`);
  return next;
}

export async function storedExploitCopy(db: Db, taskId: string): Promise<AnySealedBox | null> {
  const row = await db.prepare("SELECT body FROM exploit_copies WHERE task_id = ?").bind(taskId).first<{ body: string }>();
  return row ? (JSON.parse(row.body) as AnySealedBox) : null;
}

/** The two boxes the arbiter judged, as it asks for them back. */
async function judgedBoxes(db: Db, task: TaskRow, arbiter: RetestArbiter) {
  const terms = await findArbiterTerms(db, task.id, arbiter);
  const exploit = (await boxesOf(db, task.id, "exploit")).find((box) => box.attempt === task.winning_attempt);
  if (!terms || !exploit) throw new RetestError(409, "the sealed boxes of this task cannot be read by the arbiter any more");
  return { taskId: task.id, attempt: task.winning_attempt, terms: JSON.parse(terms.body), exploit: JSON.parse(exploit.body) };
}

async function answerOf<T>(response: Response | null): Promise<T> {
  if (!response) throw new RetestError(503, "the arbiter did not answer in time; nothing was used, try again");
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  // 400 is about the request (a box or the fix); everything else is between the app and the arbiter.
  if (!response.ok) throw new RetestError(response.status === 400 ? 400 : 502, `the arbiter refused: ${body.error ?? response.status}`);
  return body;
}

/** Asks the arbiter for the exploit sealed to the requester, and keeps that copy. */
export async function deliverExploit(db: Db, task: TaskRow, arbiter: RetestArbiter, ask: AskArbiter, checkShape: (box: unknown) => Promise<{ box: AnySealedBox; id: string }>, now = nowSeconds()): Promise<AnySealedBox> {
  requireRetestWindow(task, now);
  const answer = await answerOf<{ exploit: unknown }>(await ask("/deliver", await judgedBoxes(db, task, arbiter)));
  const { box, id } = await checkShape(answer.exploit);
  // Two clicks at once: the first copy stays, both open to the same exploit.
  await db.prepare("INSERT OR IGNORE INTO exploit_copies (task_id, box_id, body, created_at) VALUES (?, ?, ?, ?)").bind(task.id, id, JSON.stringify(box), now).run();
  return box;
}

/** Runs one retest and records its signed result. Nothing is recorded unless both signatures verify. */
export async function runRetest(db: Db, task: TaskRow, arbiter: RetestArbiter, ask: AskArbiter, input: { number: number; fix: AnySealedBox; fixId: string }, now = nowSeconds()) {
  requireRetestWindow(task, now);
  const number = await requireRetestLeft(db, task.id, input.number);
  const answer = await answerOf<{ retest: Parameters<typeof retestFromJson>[0]; signature: string; pqSignature?: string; details: AnySealedBox }>(
    await ask("/retest", { ...(await judgedBoxes(db, task, arbiter)), number, fix: input.fix }),
  );
  const pqSignature = await checkRetestSignatures(answer, arbiter);
  const retest = pqSignature === false ? null : retestFromJson(answer.retest);
  if (!retest || retest.taskId !== task.id || retest.number !== number || retest.attempt !== task.winning_attempt || retest.fixHash.toLowerCase() !== `0x${input.fixId}`) {
    throw new RetestError(502, "the retest signature does not match the arbiter; nothing was recorded");
  }
  const result = await db
    .prepare("INSERT OR IGNORE INTO retests (task_id, number, result, retest_json, signature, pq_signature, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(task.id, number, retest.result, JSON.stringify(answer.retest), answer.signature, pqSignature as string | null, JSON.stringify(answer.details), now)
    .run();
  if (result.meta.changes !== 1) throw new ConflictError("another retest with this number finished first; reload and look at its result");
  return { retest: answer.retest, signature: answer.signature, pqSignature: pqSignature as string | null, details: answer.details, left: retestsLeft(await retestRows(db, task.id)) };
}

/** The PQ signature to store, null when the arbiter has no ML-DSA key, false when a required signature is wrong. */
async function checkRetestSignatures(answer: { retest: unknown; signature: unknown; pqSignature?: unknown }, arbiter: VerdictSigner): Promise<string | null | false> {
  let retest: Retest;
  try {
    retest = retestFromJson(answer.retest as Parameters<typeof retestFromJson>[0]);
  } catch {
    return false;
  }
  if (typeof answer.signature !== "string" || !(await verifyRetest(retest, answer.signature as Hex, arbiter.signer).catch(() => false))) return false;
  if (!arbiter.verdictPublicKeyPq) return null;
  if (typeof answer.pqSignature !== "string" || !verifyRetestPq(retest, answer.pqSignature, arbiter.verdictPublicKeyPq)) return false;
  return answer.pqSignature.replace(/^0x/, "").toLowerCase();
}

/** Cron: deletes exploit copies 30 days after payment and clears retest details 30 days after the retest. */
export async function pruneRetestCopies(db: Db, now = nowSeconds()): Promise<number> {
  const cutoff = now - RETEST_DAYS * 86_400;
  const copies = await db.prepare("DELETE FROM exploit_copies WHERE task_id IN (SELECT id FROM tasks WHERE state = 'paid' AND updated_at <= ?)").bind(cutoff).run();
  const details = await db.prepare("UPDATE retests SET details = NULL WHERE details IS NOT NULL AND created_at <= ?").bind(cutoff).run();
  return copies.meta.changes + details.meta.changes;
}

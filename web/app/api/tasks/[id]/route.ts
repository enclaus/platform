// GET /api/tasks/:id   public metadata for anyone; sealed boxes only for the people who can open them.
// Open contests also return their terms in the clear (publicTerms): anyone may enter.
import { NextResponse } from "next/server";
import { recipientIdOf } from "@enclaus/core";
import { ApiError, isWallet, publicTask, route } from "@/lib/api";
import { boxesOf, getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { firstLookEnds, firstLookRules } from "@/lib/first-look";
import { retestRows, storedExploitCopy } from "@/lib/retests";
import { currentWallet } from "@/lib/session";

export const GET = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  const wallet = await currentWallet();
  const isRequester = wallet !== null && isWallet(task.requester, wallet);
  const isWorker = wallet !== null && isWallet(task.worker, wallet) && task.worker_key !== null;

  const boxes: Record<string, unknown[]> = {};
  if (isRequester) {
    boxes.terms = (await boxesOf(db, id, "terms")).map((b) => JSON.parse(b.body));
    boxes.verdicts = (await boxesOf(db, id, "verdict-details")).map((b) => ({ attempt: b.attempt, box: JSON.parse(b.body) }));
    const copy = await storedExploitCopy(db, id);
    if (copy) boxes.exploit = [copy];
    boxes.retests = (await retestRows(db, id)).map((row) => ({ number: row.number, retest: JSON.parse(row.retest_json), signature: row.signature, pqSignature: row.pq_signature, details: row.details ? JSON.parse(row.details) : null }));
  } else if (isWorker) {
    const own = [await recipientIdOf(task.worker_key!), ...(task.worker_key_v2 ? [await recipientIdOf(task.worker_key_v2)] : [])];
    boxes.terms = (await Promise.all(own.map((recipient) => boxesOf(db, id, "terms", recipient)))).flat().map((b) => JSON.parse(b.body));
  }
  const attempts = (await db.prepare("SELECT attempt, worker, outcome, verdict_json, signature, pq_signature, created_at FROM attempts WHERE task_id = ? ORDER BY attempt").bind(id).all()).results;
  // First look: while set and in the future, only token holders (and the requester) can ask for it.
  const ends = firstLookEnds(task, firstLookRules());
  const firstLookUntil = ends !== null && ends > Math.floor(Date.now() / 1000) ? ends : null;
  const publicTerms = task.kind === "contest" && task.public_terms ? JSON.parse(task.public_terms) : null;
  return NextResponse.json({ task: { ...publicTask(task), firstLookUntil }, publicTerms, role: isRequester ? "requester" : isWorker ? "worker" : "viewer", boxes, attempts });
});

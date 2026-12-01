// POST /api/tasks/:id/submit { exploit }   the locked worker submits an exploit sealed to the arbiter.
// The arbiter checks it first; only then does the attempt count, so an arbiter outage costs the
// worker nothing. The signed verdict is verified against the arbiter's published signer before it
// is stored, and the requester's copy of the details is stored sealed.
import { NextResponse } from "next/server";
import { type Verdict, verdictFromJson, verifyVerdict } from "@enclaus/core";
import { ApiError, arbiterAttestation, arbiterFetch, requireArbiterAwake, checkBox, isWallet, publicTask, readJson, requireWallet, route } from "@/lib/api";
import { addBox, applyEvent, boxesOf, getTask } from "@/lib/db";
import { settleTask } from "@/lib/settle";
import { checkSubmitLimits } from "@/lib/limits";
import { database } from "@/lib/env";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const worker = await requireWallet();
  const body = await readJson<{ exploit?: unknown }>(request);
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.worker, worker)) throw new ApiError(403, "only the locked worker can submit");
  if (task.state !== "working") throw new ApiError(409, "the task is not accepting a submission now");
  const attempt = task.attempts_used + 1;

  // The enclave may be stopped between tasks: wake it, and ask the worker to come back if it was asleep.
  await requireArbiterAwake();
  // Counted only once the enclave is up, so "starting" retries do not use the hourly allowance.
  await checkSubmitLimits(db, worker);
  const arbiter = await arbiterAttestation();
  const exploit = await checkBox(body.exploit, arbiter.sealingPublicKey, "the exploit");
  const [termsForArbiter] = await boxesOf(db, id, "terms", arbiter.sealingPublicKey);
  if (!termsForArbiter) throw new ApiError(409, "the arbiter's key changed since this task was sealed; the task must be posted again");

  const response = await arbiterFetch("/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId: id, attempt, terms: JSON.parse(termsForArbiter.body), exploit: exploit.box }),
  });
  if (!response) throw new ApiError(503, "the arbiter is not reachable; your attempt was not used");
  const result = await response.json();
  if (!response.ok) throw new ApiError(response.status === 400 ? 400 : 502, `the arbiter refused the submission: ${result.error ?? response.status}`);

  const verdict: Verdict = verdictFromJson(result.verdict);
  const genuine = verdict.taskId === id && verdict.attempt === attempt && (await verifyVerdict(verdict, result.signature, arbiter.signer));
  if (!genuine) throw new ApiError(502, "the verdict signature does not match the arbiter; nothing was recorded");
  // The arbiter signs the commitment it recomputed from the sealed terms. If it differs from the one
  // the escrow was locked against, the requester sealed different terms than they committed to:
  // the arbiter could never release this escrow, so say so instead of burning the attempt.
  if (verdict.commitment.toLowerCase() !== task.commitment.toLowerCase()) {
    throw new ApiError(409, "the sealed terms do not match the task's commitment; this task cannot pay out, your attempt was not used");
  }

  await addBox(db, { id: exploit.id, task_id: id, kind: "exploit", attempt, recipient: exploit.box.to, body: JSON.stringify(exploit.box) });
  const details = await checkBox(result.details, result.details?.to ?? "", "verdict details");
  await addBox(db, { id: details.id, task_id: id, kind: "verdict-details", attempt, recipient: details.box.to, body: JSON.stringify(details.box) });
  await db
    .prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, verdict_json, signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, attempt, worker, verdict.outcome, JSON.stringify(result.verdict), result.signature, Math.floor(Date.now() / 1000))
    .run();
  // Only a signed "condition-true" pays. Invalid or inconsistent results use the attempt like a miss.
  if (verdict.outcome !== "condition-true") {
    await applyEvent(db, id, "submit");
    const after = await applyEvent(db, id, "conditionFalse");
    return NextResponse.json({ task: publicTask(after), verdict: result.verdict, signature: result.signature, signer: arbiter.signer });
  }
  // True: the task stays "checking" until the arbiter's release succeeds. If settling fails now
  // (chain busy, arbiter out of gas), POST /settle retries; the arbiter never sends a tx twice.
  await applyEvent(db, id, "submit", { winning_attempt: attempt });
  const settled = await settleTask(db, id);
  return NextResponse.json({ task: publicTask(settled.task), pending: settled.pending, verdict: result.verdict, signature: result.signature, signer: arbiter.signer });
});

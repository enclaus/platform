// POST /api/tasks/:id/submit { exploit, attempt? }   the locked worker submits an exploit sealed to the arbiter.
// The arbiter checks it first; only then does the attempt count, so an arbiter outage costs the
// worker nothing. The signed verdict is verified against the arbiter's published signer before it
// is stored, and the requester's copy of the details is stored sealed.
//
// Open contests: any signed-in wallet (holders only, when the contest has a minimum) may submit while the contest is open. `attempt` is the number
// the exploit was sealed to (task attemptsUsed + 1). One submission is checked at a time: the attempt
// is reserved with a compare-and-set before the enclave runs, so two wallets can never both win; a
// second wallet gets "busy" without using anything. The verdict names the submitting wallet, and only
// that wallet can be paid (the arbiter checks the payee). If the arbiter's answer never arrives, the
// contest stays "checking" and the cron asks for the same attempt again (504 to the wallet), so a win
// the arbiter signed is never dropped (lib/contest-check.ts).
import { NextResponse } from "next/server";
import { type Verdict, verdictFromJson } from "@enclaus/core";
import { checkVerdictSignatures } from "@/lib/verdict-signatures";
import { ApiError, arbiterAttestation, arbiterFetch, requireArbiterAwake, checkBox, checkBoxShape, isWallet, publicTask, readJson, requireFormatV2, requireWallet, route } from "@/lib/api";
import { addBox, applyEvent, boxesOf, findArbiterTerms, getTask } from "@/lib/db";
import { settleTask } from "@/lib/settle";
import { checkContestSubmitLimits, checkSubmitLimits } from "@/lib/limits";
import { appEnv, database } from "@/lib/env";
import { recordTaskEvent } from "@/lib/participants";
import { KESTREL } from "@/lib/contest";
import { assertHolderAccess } from "@/lib/contest-gate";

import { ConflictError, type Db, type TaskRow } from "@/lib/db";
import { HELD_MESSAGE, askArbiter, clearPendingCheck, recordContestVerdict, savePendingCheck } from "@/lib/contest-check";
import type { Address } from "viem";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const worker = await requireWallet();
  const body = await readJson<{ exploit?: unknown; attempt?: unknown }>(request);
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (task.kind === "contest") return submitToContest(db, task, worker, body);
  if (!isWallet(task.worker, worker)) throw new ApiError(403, "only the locked worker can submit");
  if (task.state !== "working") throw new ApiError(409, "the task is not accepting a submission now");
  const attempt = task.attempts_used + 1;

  // The enclave may be stopped between tasks: wake it, and ask the worker to come back if it was asleep.
  await requireArbiterAwake();
  // Counted only once the enclave is up, so "starting" retries do not use the hourly allowance.
  await checkSubmitLimits(db, worker);
  const arbiter = await arbiterAttestation();
  const exploit = await checkBox(body.exploit, [arbiter.sealingPublicKey, arbiter.sealingPublicKeyV2], "the exploit");
  // Format v2 for new data; a task already worked with a v1 worker key (requested before 2026-12-15) may finish in v1.
  if (task.worker_key_v2) requireFormatV2(exploit.box, "the exploit");
  const termsForArbiter = await findArbiterTerms(db, id, arbiter);
  if (!termsForArbiter) throw new ApiError(409, "the arbiter's key changed since this task was sealed; the task must be posted again");

  const response = await arbiterFetch("/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Tasks that hand over the exploit name the worker in the verdict, and the arbiter pays only that wallet.
    body: JSON.stringify({ taskId: id, attempt, terms: JSON.parse(termsForArbiter.body), exploit: exploit.box, ...(task.deliver_exploit === 1 ? { worker } : {}) }),
  });
  if (!response) throw new ApiError(503, "the arbiter is not reachable; your attempt was not used");
  const result = await response.json();
  if (!response.ok) throw new ApiError(response.status === 400 ? 400 : 502, `the arbiter refused the submission: ${result.error ?? response.status}`);

  const verdict: Verdict = verdictFromJson(result.verdict);
  const signed = verdict.taskId === id && verdict.attempt === attempt ? await checkVerdictSignatures(verdict, result.signature, result.pqSignature, arbiter) : false;
  if (!signed) throw new ApiError(502, "the verdict signature does not match the arbiter; nothing was recorded");
  if (task.deliver_exploit === 1 && !isWallet(verdict.worker ?? null, worker)) throw new ApiError(502, "the verdict does not name your wallet; nothing was recorded");
  // The arbiter signs the commitment it recomputed from the sealed terms. If it differs from the one
  // the escrow was locked against, the requester sealed different terms than they committed to:
  // the arbiter could never release this escrow, so say so instead of burning the attempt.
  if (verdict.commitment.toLowerCase() !== task.commitment.toLowerCase()) {
    throw new ApiError(409, "the sealed terms do not match the task's commitment; this task cannot pay out, your attempt was not used");
  }

  await addBox(db, { id: exploit.id, task_id: id, kind: "exploit", attempt, recipient: exploit.box.to, body: JSON.stringify(exploit.box), holder: "arbiter" });
  const details = await checkBoxShape(result.details, "verdict details");
  await addBox(db, { id: details.id, task_id: id, kind: "verdict-details", attempt, recipient: details.box.to, body: JSON.stringify(details.box), holder: "requester" });
  await db
    .prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, verdict_json, signature, pq_signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, attempt, worker, verdict.outcome, JSON.stringify(result.verdict), result.signature, signed.pqSignature, Math.floor(Date.now() / 1000))
    .run();
  // Only a signed "condition-true" pays. Invalid or inconsistent results use the attempt like a miss.
  if (verdict.outcome !== "condition-true") {
    await applyEvent(db, id, "submit");
    const after = await applyEvent(db, id, "conditionFalse");
    return NextResponse.json({ task: publicTask(after), verdict: result.verdict, signature: result.signature, pqSignature: signed.pqSignature, signer: arbiter.signer });
  }
  // True: the task stays "checking" until the arbiter's release succeeds. If settling fails now
  // (chain busy, arbiter out of gas), POST /settle retries; the arbiter never sends a tx twice.
  await applyEvent(db, id, "submit", { winning_attempt: attempt });
  const settled = await settleTask(db, id);
  return NextResponse.json({ task: publicTask(settled.task), pending: settled.pending, verdict: result.verdict, signature: result.signature, pqSignature: signed.pqSignature, signer: arbiter.signer });
});

const CONTEST_CLOSED: Partial<Record<TaskRow["state"], string>> = {
  checking: "another submission is being checked right now; try again in a minute (your attempt was not used)",
  won: "this contest has a winner; payment is on its way",
  paying: "this contest has a winner; payment is on its way",
  paid: "this contest has been won and paid",
  expired: "this contest ended without a winner",
  cancelled: "this contest was cancelled",
  draft: "this contest is not open yet",
};

async function submitToContest(db: Db, task: TaskRow, worker: Address, body: { exploit?: unknown; attempt?: unknown }) {
  const id = task.id;
  if (isWallet(task.requester, worker)) throw new ApiError(403, "you cannot enter your own contest");
  if (worker.toLowerCase() === KESTREL) throw new ApiError(403, "Kestrel does not enter Enclaus contests");
  if (task.state !== "open") throw new ApiError(409, CONTEST_CLOSED[task.state] ?? "this contest is not accepting submissions");
  const attempt = task.attempts_used + 1;
  if (body.attempt !== undefined && body.attempt !== attempt) {
    throw new ApiError(409, `the next attempt number is now ${attempt}: seal your exploit to "exploit:${id}:${attempt}" and submit again (nothing was used)`);
  }

  // Holder-only contests: checked first, so a wallet that may not enter never wakes the enclave or uses a limit.
  await assertHolderAccess(task.holder_min, worker);
  await requireArbiterAwake();
  await checkContestSubmitLimits(db, id, worker);
  await checkSubmitLimits(db, worker);
  const arbiter = await arbiterAttestation();
  const exploit = await checkBox(body.exploit, [arbiter.sealingPublicKey, arbiter.sealingPublicKeyV2], "the exploit");
  requireFormatV2(exploit.box, "the exploit");
  // Checked here too (askArbiter repeats it), so a contest that cannot be judged is refused before anything is reserved.
  if (!(await findArbiterTerms(db, id, arbiter))) throw new ApiError(409, "the arbiter's key changed since this contest was sealed; it must be posted again");

  // Reserve the attempt: open -> checking with attempts_used = attempt, compare-and-set on both.
  // Whoever loses the race gets "busy" and has used nothing.
  try {
    await applyEvent(db, id, "submit");
  } catch (error) {
    if (error instanceof ConflictError) throw new ApiError(409, CONTEST_CLOSED.checking!);
    throw error;
  }
  const pending = { attempt, worker, exploit: exploit.box, exploitId: exploit.id, tries: 0 };
  let recorded = false;
  // Set when the arbiter may have judged the attempt but its answer is missing: the contest stays
  // "checking" and the cron asks the arbiter again for the same attempt (lib/contest-check.ts).
  let held = false;
  let failure = "stopped before a verdict";
  try {
    // Kept before the arbiter is asked, so a lost answer can be asked for again.
    await savePendingCheck(db, id, pending);
    const outcome = await askArbiter(appEnv(), db, task, arbiter, pending);
    if (outcome.kind === "no-answer") {
      held = true;
      throw new ApiError(504, HELD_MESSAGE);
    }
    if (outcome.kind === "refused") throw new ApiError(outcome.status, outcome.message);

    let after: TaskRow;
    try {
      after = await recordContestVerdict(db, id, pending, outcome);
    } catch (error) {
      // The verdict is signed but did not fully reach the database: the cron finishes it (from the
      // attempt row if it was written, otherwise by asking the arbiter again).
      held = true;
      console.error("contest verdict not recorded:", (error as Error).message);
      throw new ApiError(504, HELD_MESSAGE);
    }
    recorded = true;
    const signed = { verdict: outcome.verdictJson, signature: outcome.signature, pqSignature: outcome.pqSignature, signer: arbiter.signer };
    if (outcome.verdict.outcome !== "condition-true") return NextResponse.json({ task: publicTask(after), ...signed });
    // A win: the cron locks the bounty for this wallet and the arbiter releases it (lib/contest-payout.ts);
    // the task page shows the signed verdict meanwhile.
    return NextResponse.json({ task: publicTask(after), pending: "you won: the bounty is being locked for your wallet and released, usually within 10 minutes", ...signed });
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    // Anything the arbiter turned down, or that stopped before it was asked, hands the contest back to
    // everyone. The attempt number stays used (the exploit was sealed to it), which costs the worker
    // nothing; the failure is logged so it shows in the participant count and the wallet's daily limit.
    if (!recorded && !held) {
      await applyEvent(db, id, "conditionFalse").catch(() => undefined);
      await clearPendingCheck(db, id).catch(() => undefined);
      await recordTaskEvent(db, { taskId: id, wallet: worker, kind: "submit-failed", attempt, detail: failure });
    }
  }
}

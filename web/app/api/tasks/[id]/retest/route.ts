// POST /api/tasks/:id/retest { fix, number }   requester only, paid tasks with the hand-over term.
// `fix` is the fixed source sealed to the arbiter (context "fix:<id>:<number>"). The arbiter runs the paid
// exploit on the original and on the fix, and signs the result. 3 retests within 30 days of payment; one
// that gave no answer is not counted. The fix itself is not stored.
import { NextResponse } from "next/server";
import { ApiError, arbiterAttestation, checkBox, readJson, requireArbiterAwake, requireFormatV2, requireWallet, route } from "@/lib/api";
import { checkRetestLimits } from "@/lib/limits";
import { askRetestArbiter, retestTask } from "@/lib/retest-request";
import { database } from "@/lib/env";
import { RetestError, requireRetestLeft, requireRetestWindow, runRetest } from "@/lib/retests";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const body = await readJson<{ fix?: unknown; number?: unknown }>(request);
  const db = database();
  const task = await retestTask(db, id, wallet);
  try {
    requireRetestWindow(task);
    const number = await requireRetestLeft(db, id, body.number);
    await requireArbiterAwake();
    const arbiter = await arbiterAttestation();
    const fix = await checkBox(body.fix, [arbiter.sealingPublicKeyV2], "the fix");
    requireFormatV2(fix.box, "the fix");
    // Counted last, so a refused or "starting" request does not use the daily allowance.
    await checkRetestLimits(db, wallet);
    return NextResponse.json(await runRetest(db, task, arbiter, askRetestArbiter, { number, fix: fix.box, fixId: fix.id }));
  } catch (error) {
    if (error instanceof RetestError) throw new ApiError(error.status, error.message);
    throw error;
  }
});

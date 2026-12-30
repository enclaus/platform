// POST /api/tasks/:id/deliver {}   requester only, paid tasks with the hand-over term, 30 days.
// Returns the winning exploit sealed to the requester. The first call asks the arbiter, which checks its
// own payment record; later calls return the copy kept from then.
import { NextResponse } from "next/server";
import { ApiError, arbiterAttestation, checkBoxShape, requireArbiterAwake, requireWallet, route } from "@/lib/api";
import { askRetestArbiter, retestTask } from "@/lib/retest-request";
import { database } from "@/lib/env";
import { RetestError, deliverExploit, requireRetestWindow, storedExploitCopy } from "@/lib/retests";

export const POST = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const db = database();
  const task = await retestTask(db, id, wallet);
  try {
    requireRetestWindow(task);
    const stored = await storedExploitCopy(db, id);
    if (stored) return NextResponse.json({ exploit: stored });
    await requireArbiterAwake();
    const exploit = await deliverExploit(db, task, await arbiterAttestation(), askRetestArbiter, (box) => checkBoxShape(box, "the exploit copy"));
    return NextResponse.json({ exploit });
  } catch (error) {
    if (error instanceof RetestError) throw new ApiError(error.status, error.message);
    throw error;
  }
});

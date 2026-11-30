// POST /api/tasks/:id/settle   requester or worker: retry the payout of a condition-true verdict.
// Safe to call any number of times: the arbiter records each transaction and never sends one twice.
import { NextResponse } from "next/server";
import { ApiError, isWallet, publicTask, requireWallet, route } from "@/lib/api";
import { getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { settleTask } from "@/lib/settle";

export const POST = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet) && !isWallet(task.worker, wallet)) throw new ApiError(403, "only the requester or the worker can settle");
  const outcome = await settleTask(db, id);
  return NextResponse.json({ task: publicTask(outcome.task), pending: outcome.pending }, { status: outcome.pending ? 202 : 200 });
});

// POST /api/tasks/:id/decline   requester only; no money is locked in the states that allow it.
import { NextResponse } from "next/server";
import { ApiError, isWallet, publicTask, requireWallet, route } from "@/lib/api";
import { applyEvent, getTask } from "@/lib/db";
import { database } from "@/lib/env";

export const POST = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet)) throw new ApiError(403, "only the requester can do this");
  return NextResponse.json({ task: publicTask(await applyEvent(db, id, "decline")) });
});

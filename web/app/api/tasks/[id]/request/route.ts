// POST /api/tasks/:id/request { workerKey }   a worker asks to take an open task.
import { NextResponse } from "next/server";
import { checkRequestLimits } from "@/lib/limits";
import { ApiError, isWallet, publicTask, readJson, requireWallet, route } from "@/lib/api";
import { applyEvent, getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { firstLookEnds, firstLookRules, firstLookViewer, heldBackFrom, utcClock } from "@/lib/first-look";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const worker = await requireWallet();
  const { workerKey } = await readJson<{ workerKey?: string }>(request);
  if (!/^[0-9a-f]{64}$/.test(workerKey ?? "")) throw new ApiError(400, "workerKey must be your 32-byte X25519 public key (hex)");
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (isWallet(task.requester, worker)) throw new ApiError(403, "you cannot work on your own task");
  if (task.kind === "contest") throw new ApiError(409, "this is an open contest: no need to ask, submit an exploit directly");
  const rules = firstLookRules();
  if (heldBackFrom(task, rules, await firstLookViewer(worker, rules), Math.floor(Date.now() / 1000))) {
    throw new ApiError(403, `this task is open to token holders first; every wallet can ask for it from ${utcClock(firstLookEnds(task, rules)!)}`);
  }
  await checkRequestLimits(db, worker);
  return NextResponse.json({ task: publicTask(await applyEvent(db, id, "request", { worker, worker_key: workerKey })) });
});

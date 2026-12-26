// POST /api/tasks/:id/request { workerKey }   a worker asks to take an open task.
import { NextResponse } from "next/server";
import { checkRequestLimits } from "@/lib/limits";
import { sealingKeyVersion } from "@enclaus/core";
import { ApiError, FORMAT_V1_REFUSED, isSealingKey, isWallet, publicTask, readJson, requireWallet, route } from "@/lib/api";
import { applyEvent, getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { recordTaskEvent } from "@/lib/participants";
import { firstLookEnds, firstLookRules, firstLookViewer, heldBackFrom, utcClock } from "@/lib/first-look";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const worker = await requireWallet();
  const { workerKey, workerKeyV2 } = await readJson<{ workerKey?: string; workerKeyV2?: string }>(request);
  if (!/^[0-9a-f]{64}$/.test(workerKey ?? "")) throw new ApiError(400, "workerKey must be your 32-byte X25519 public key (hex)");
  // Format v2 only for new requests (lib/api.ts FORMAT_V1_REFUSED): the requester seals the terms to this key.
  if (workerKeyV2 === undefined) throw new ApiError(400, `this request has no workerKeyV2: it ${FORMAT_V1_REFUSED}`);
  if (!(isSealingKey(workerKeyV2) && sealingKeyVersion(workerKeyV2) === 2)) throw new ApiError(400, "workerKeyV2 must be your 1216-byte X-Wing public key (lowercase hex)");
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (isWallet(task.requester, worker)) throw new ApiError(403, "you cannot work on your own task");
  if (task.kind === "contest") throw new ApiError(409, "this is an open contest: no need to ask, submit an exploit directly");
  const rules = firstLookRules();
  const now = Math.floor(Date.now() / 1000);
  if (heldBackFrom(task, rules, await firstLookViewer(worker, rules, [task], now), now)) {
    throw new ApiError(403, `this task is open to token holders first; every wallet can ask for it from ${utcClock(firstLookEnds(task, rules)!)}`);
  }
  await checkRequestLimits(db, worker);
  const requested = await applyEvent(db, id, "request", { worker, worker_key: workerKey, worker_key_v2: workerKeyV2 });
  await recordTaskEvent(db, { taskId: id, wallet: worker, kind: "request" });
  return NextResponse.json({ task: publicTask(requested) });
});

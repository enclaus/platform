// POST /api/tasks/:id/reseal { terms, replaces }   requester only, live exclusive tasks.
// Replaces the requester's own copy of the terms (box id `replaces`, sealed to an older key) with
// `terms`, sealed to their v3 key (docs/plan-pq-v3.md, 1c). Clients do this on their own after the
// owner keeps a sealing secret; the arbiter's and the worker's copies cannot be replaced.
import { NextResponse } from "next/server";
import { ApiError, checkBoxShape, isWallet, readJson, requireFormatV2, requireWallet, route } from "@/lib/api";
import { getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { PersonBoxError, replaceRequesterTerms } from "@/lib/person-boxes";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const body = await readJson<{ terms?: unknown; replaces?: string }>(request);
  if (!/^[0-9a-f]{64}$/.test(body.replaces ?? "")) throw new ApiError(400, "replaces must be the id (sha256 hex) of your current terms box");
  const { box, id: boxId } = await checkBoxShape(body.terms, "terms");
  requireFormatV2(box, "terms");
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet)) throw new ApiError(403, "only the requester can do this");
  try {
    await replaceRequesterTerms(db, task, { id: boxId, to: box.to, body: JSON.stringify(box) }, body.replaces!);
  } catch (error) {
    if (error instanceof PersonBoxError) throw new ApiError(error.status, error.message);
    throw error;
  }
  return NextResponse.json({ ok: true, id: boxId });
});

// GET /api/tasks/:id/proof   the public proof of a paid task (lib/proof.ts), for agents and checkers.
// 404 for tasks without a public proof page.
import { NextResponse } from "next/server";
import { ApiError, route } from "@/lib/api";
import { database } from "@/lib/env";
import { taskProof } from "@/lib/proof";

export const GET = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const proof = await taskProof(database(), id);
  if (!proof) throw new ApiError(404, "this task has no public proof");
  return NextResponse.json(
    { ...proof, page: `https://enclaus.dev/proof/${proof.taskId}` },
    { headers: { "cache-control": "public, max-age=300" } },
  );
});

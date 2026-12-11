// GET /api/workers   public worker board ("check before you hire"): every wallet that has attempted a
// task or been paid, with its counts. No sign in; sealed task content is never read.
import { NextResponse } from "next/server";
import { route } from "@/lib/api";
import { database } from "@/lib/env";
import { EXPLORER } from "@/lib/task-view";
import { workerBoard } from "@/lib/worker-record";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const workers = await workerBoard(database());
  return NextResponse.json({ v: 1, explorer: EXPLORER, workers }, { headers: { "cache-control": "public, max-age=60, s-maxage=300" } });
});

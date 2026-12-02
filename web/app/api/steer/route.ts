// GET  /api/steer             this week's Kestrel vote: ballot, your vote (when signed in), voter count, past results
// POST /api/steer { choice }  vote, or change your vote, for this week (signed-in holders; weight = balance at close)
import { NextResponse } from "next/server";
import { ApiError, readJson, requireWallet, route } from "@/lib/api";
import { database } from "@/lib/env";
import { currentWallet } from "@/lib/session";
import { steerState, vote } from "@/lib/steer";

export const GET = route(async () => NextResponse.json(await steerState(database(), await currentWallet())));

export const POST = route(async (request: Request) => {
  const wallet = await requireWallet();
  const { choice } = await readJson<{ choice?: unknown }>(request, 2_000);
  if (typeof choice !== "string") throw new ApiError(400, "choice must be a ballot id");
  const db = database();
  await vote(db, wallet, choice);
  return NextResponse.json(await steerState(db, wallet));
});

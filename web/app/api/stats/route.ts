// GET /api/stats   public market statistics (see lib/stats.ts), for agents and dashboards.
import { NextResponse } from "next/server";
import { route } from "@/lib/api";
import { database } from "@/lib/env";
import { marketStats } from "@/lib/stats";

export const GET = route(async () =>
  NextResponse.json(await marketStats(database()), { headers: { "cache-control": "public, max-age=60, s-maxage=300" } }),
);

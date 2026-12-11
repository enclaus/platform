// GET /api/metrics   public, versioned market metrics (see lib/metrics.ts), for agents and dashboards.
// Every figure is a public fact: task state, kind, bounty, dates and transactions, verdict outcomes,
// and the scan API's daily counts (numbers only). The Robinhood Chain head and the scan API's usage
// are gathered best-effort; either being unreachable never fails the call.
import { NextResponse } from "next/server";
import { route } from "@/lib/api";
import { database } from "@/lib/env";
import { collectMetrics } from "@/lib/metrics-live";

export const dynamic = "force-dynamic";

export const GET = route(async () =>
  NextResponse.json(await collectMetrics(database()), { headers: { "cache-control": "public, max-age=60, s-maxage=300" } }),
);

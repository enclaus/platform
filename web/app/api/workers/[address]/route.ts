// GET /api/workers/:address   one wallet's public record: tasks attempted, exploits submitted and
// proven, payouts (with their release transactions) and first/last activity. No sign in; sealed task
// content is never read. The SDK's workerRecord() and the MCP tool read this.
import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { ApiError, route } from "@/lib/api";
import { database } from "@/lib/env";
import { workerRecord } from "@/lib/worker-record";

export const dynamic = "force-dynamic";

export const GET = route(async (_request: Request, { params }: { params: Promise<{ address: string }> }) => {
  const { address } = await params;
  if (!isAddress(address, { strict: false })) throw new ApiError(400, "address must be 0x and 40 hex characters");
  const record = await workerRecord(database(), address);
  return NextResponse.json(record, { headers: { "cache-control": "public, max-age=60, s-maxage=300" } });
});

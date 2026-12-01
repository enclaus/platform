// GET /api/token   the token contract address (TOKEN_ADDRESS secret, lib/token.ts), or null before
// launch. Read by the navbar's CA chip so the site pages themselves can stay static.
import { NextResponse } from "next/server";
import { route } from "@/lib/api";
import { EXPLORER_TOKEN_URL, tokenAddress } from "@/lib/token";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const address = tokenAddress();
  return NextResponse.json(
    { address, explorer: address ? `${EXPLORER_TOKEN_URL}${address}` : null },
    { headers: { "cache-control": "public, max-age=60" } },
  );
});

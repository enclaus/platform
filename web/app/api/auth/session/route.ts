import { NextResponse } from "next/server";
import { currentWallet } from "@/lib/session";

export async function GET() {
  return NextResponse.json({ address: await currentWallet() }, { headers: { "cache-control": "no-store" } });
}

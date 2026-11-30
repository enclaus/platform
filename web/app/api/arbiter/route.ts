// The arbiter's public keys, so the browser knows what to seal to. Never includes private keys.
import { NextResponse } from "next/server";
import { arbiterAttestation, route } from "@/lib/api";

export const GET = route(async () => NextResponse.json(await arbiterAttestation(), { headers: { "cache-control": "no-store" } }));

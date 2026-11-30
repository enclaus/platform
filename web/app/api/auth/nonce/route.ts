// Issues a one-time nonce for the sign-in message, kept in a short-lived signed cookie.
import { NextResponse } from "next/server";
import { NONCE_COOKIE, NONCE_SECONDS, cookieOptions, newNonce, signToken } from "@/lib/auth";
import { serverEnv } from "@/lib/env";

export async function GET(request: Request) {
  const nonce = newNonce();
  const token = await signToken("nonce", { n: nonce, exp: Math.floor(Date.now() / 1000) + NONCE_SECONDS }, serverEnv("SESSION_SECRET"));
  const response = NextResponse.json({ nonce }, { headers: { "cache-control": "no-store" } });
  response.cookies.set(NONCE_COOKIE, token, cookieOptions(NONCE_SECONDS, new URL(request.url).protocol === "https:"));
  return response;
}

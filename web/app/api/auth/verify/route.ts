// Checks the signed sign-in message and starts a session. Each nonce works once: it is recorded in
// D1 (used_nonces) on first use, and the nonce cookie is cleared whatever the outcome.
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { AuthError, NONCE_COOKIE, SESSION_COOKIE, SESSION_SECONDS, cookieOptions, readToken, signToken, verifySignIn } from "@/lib/auth";
import { checkAccess } from "@/lib/access";
import { chainClient } from "@/lib/chain";
import { consumeNonce } from "@/lib/db";
import { database, serverEnv } from "@/lib/env";

export async function POST(request: Request) {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const secret = serverEnv("SESSION_SECRET");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const nonce = await readToken("nonce", (await cookies()).get(NONCE_COOKIE)?.value, secret, nowSeconds);

  const fail = (status: number, error: string) => {
    const response = NextResponse.json({ error }, { status });
    response.cookies.set(NONCE_COOKIE, "", cookieOptions(0, secure));
    return response;
  };
  if (!nonce || typeof nonce.n !== "string") return fail(400, "sign-in expired, try again");

  let body: { message?: unknown; signature?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail(400, "send JSON");
  }
  if (typeof body.message !== "string" || typeof body.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(body.signature) || body.message.length > 2000) {
    return fail(400, "message and signature are required");
  }

  try {
    const address = await verifySignIn({ message: body.message, signature: body.signature as `0x${string}`, expectedNonce: nonce.n, domain: url.host, now: new Date(), chain: chainClient() });
    const access = await checkAccess(address);
    if (!access.allowed) return fail(403, access.message);
    // Only now, with a valid signature, spend the nonce; a second use of the same one is a replay.
    if (!(await consumeNonce(database(), nonce.n, Number(nonce.exp)))) return fail(401, "this sign-in was already used, try again");
    const response = NextResponse.json({ address });
    response.cookies.set(NONCE_COOKIE, "", cookieOptions(0, secure));
    response.cookies.set(SESSION_COOKIE, await signToken("session", { addr: address, exp: nowSeconds + SESSION_SECONDS }, secret), cookieOptions(SESSION_SECONDS, secure));
    return response;
  } catch (error) {
    return fail(401, error instanceof AuthError ? error.message : "sign-in failed");
  }
}

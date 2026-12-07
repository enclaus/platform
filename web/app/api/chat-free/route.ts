// Free private chat (see lib/free-chat.ts).
//   GET   what this wallet has left today, so the page can show "3 of 5 left" (401 when signed out)
//   POST  an already-encrypted OffRouter E2EE request; we add the app's key and pass it on, and stream the
//         encrypted answer back. We never hold a key to open it.
// The OffRouter key is the Worker secret OFFROUTER_FREE_KEY. It is never returned and never logged.
import { NextResponse } from "next/server";
import { ApiError, requireWallet, route } from "@/lib/api";
import { database, optionalEnv } from "@/lib/env";
import {
  FREE_MAX_BODY_BYTES,
  FreeChatError,
  dailyBudgetUsd,
  forwardableRequestHeaders,
  forwardableResponseHeaders,
  freeUsage,
  refuseBody,
  releaseFreeCall,
  takeFreeCall,
} from "@/lib/free-chat";

export const dynamic = "force-dynamic";

const UPSTREAM = "https://offrouter.org/v1/chat/completions";
const clientIp = (request: Request) => request.headers.get("cf-connecting-ip") ?? "";

export const GET = route(async () => {
  const wallet = await requireWallet();
  const configured = optionalEnv("OFFROUTER_FREE_KEY") !== "";
  const usage = await freeUsage(database(), wallet, dailyBudgetUsd(optionalEnv("FREE_CHAT_DAILY_USD")));
  return NextResponse.json({ enabled: configured, ...usage }, { headers: { "cache-control": "no-store" } });
});

export const POST = route(async (request: Request) => {
  const wallet = await requireWallet();
  const key = optionalEnv("OFFROUTER_FREE_KEY");
  if (!key) throw new ApiError(503, "free chat is not switched on; use your own OffRouter key");
  // The text is forwarded exactly as received: re-serialising could change bytes the E2EE headers are bound to.
  const text = await request.text();
  if (text.length > FREE_MAX_BODY_BYTES) throw new ApiError(413, "request too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "send the encrypted request as JSON");
  }
  const refusal = refuseBody(body);
  if (refusal) throw new ApiError(400, refusal);

  const db = database();
  const ip = clientIp(request);
  try {
    await takeFreeCall(db, wallet, ip, dailyBudgetUsd(optionalEnv("FREE_CHAT_DAILY_USD")));
  } catch (error) {
    if (error instanceof FreeChatError) throw new ApiError(error.status, error.message);
    throw error;
  }

  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { ...forwardableRequestHeaders(request.headers), authorization: `Bearer ${key}` },
      body: text,
      signal: request.signal,
    });
  } catch {
    await releaseFreeCall(db, wallet, ip);
    throw new ApiError(502, "OffRouter could not be reached; this message was not counted");
  }

  if (!upstream.ok) {
    // OffRouter's own error texts are not passed through: they can name the key's account. Say what matters.
    await releaseFreeCall(db, wallet, ip);
    const reply = await upstream.text().catch(() => "");
    // The browser reacts to a stale enclave key by fetching a fresh attestation, so that one answer passes unchanged.
    if (upstream.status === 409 && /e2ee_stale_key/.test(reply)) {
      return new Response(reply, { status: 409, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    console.error("free chat upstream status:", upstream.status);
    const message = upstream.status === 402 || upstream.status === 401 || upstream.status === 403
      ? "free chat is paused right now; use your own OffRouter key"
      : upstream.status === 429
        ? "OffRouter is busy; try again in a moment"
        : "OffRouter did not answer; this message was not counted";
    return NextResponse.json({ error: message }, { status: upstream.status === 429 ? 429 : 502 });
  }

  return new Response(upstream.body, { status: upstream.status, headers: forwardableResponseHeaders(upstream.headers) });
});

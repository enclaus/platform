// GET  /api/ecosystem   approved ecosystem entries, public fields only (lib/ecosystem.ts)
// POST /api/ecosystem   a signed-in wallet asks for a listing; stored as pending for the owner's review
//                       (scripts/ecosystem.ts). The owner gets one Telegram line: name and category only.
import { NextResponse } from "next/server";
import { ApiError, readJson, requireWallet, route } from "@/lib/api";
import { sendTelegram } from "@/lib/alerts";
import { EcosystemInputError, approvedEntries, parseEcosystemInput, submitEcosystemRequest } from "@/lib/ecosystem";
import { appEnv, database } from "@/lib/env";

export const dynamic = "force-dynamic";

export const GET = route(async () =>
  NextResponse.json({ entries: await approvedEntries(database()) }, { headers: { "cache-control": "public, max-age=60, s-maxage=300" } }),
);

export const POST = route(async (request: Request) => {
  const wallet = await requireWallet();
  let input;
  try {
    input = parseEcosystemInput(await readJson<unknown>(request, 4_000));
  } catch (error) {
    if (error instanceof EcosystemInputError) throw new ApiError(400, error.message);
    throw error;
  }
  const id = await submitEcosystemRequest(database(), wallet, input);
  // Best effort: a failed notification never fails the request; the owner's script lists everything.
  await sendTelegram(appEnv(), `ecosystem request: ${input.name} (${input.category}). Review: node scripts/ecosystem.ts show ${id}`).catch(() => false);
  return NextResponse.json({ ok: true }, { status: 201 });
});

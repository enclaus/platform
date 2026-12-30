// GET  /api/tasks?view=open|mine|work   lists public task metadata (open: new tasks show to token holders first)
// POST /api/tasks                       creates and publishes a sealed task (requester). With
//                                       kind "contest" and publicTerms: an open contest (starter wallet only)
import { NextResponse } from "next/server";
import { amountUnits } from "@enclaus/escrow";
import { checkPostLimits } from "@/lib/limits";
import { ApiError, FORMAT_V1_REFUSED, arbiterAttestation, checkBox, isSealingKey, publicTask, readJson, requireFormatV2, requireWallet, route } from "@/lib/api";
import { sealingKeyVersion } from "@enclaus/core";
import { addBox, applyEvent, createTask, tasksForWorker, tasksOf } from "@/lib/db";
import { openTasksFor } from "@/lib/first-look";
import { currentWallet } from "@/lib/session";
import { contestTermsJson } from "@/lib/contest";
import { parseHolderMin } from "@/lib/contest-gate";
import { arbiterDelivers } from "@/lib/retest-rules";
import { tokenAddress } from "@/lib/token";
import { starterWallet } from "@/lib/first-look";
import { isAddressEqual } from "viem";
import { database } from "@/lib/env";

export const GET = route(async (request: Request) => {
  const view = new URL(request.url).searchParams.get("view") ?? "open";
  const db = database();
  if (view === "open") {
    // Holders (first look) also get tasks still closed to everyone else, with the time they open.
    const rows = await openTasksFor(db, await currentWallet());
    return NextResponse.json({ tasks: rows.map(({ task, firstLookUntil }) => ({ ...publicTask(task), firstLookUntil })) });
  }
  const wallet = await requireWallet();
  if (view === "mine") return NextResponse.json({ tasks: (await tasksOf(db, wallet)).map(publicTask) });
  if (view === "work") return NextResponse.json({ tasks: (await tasksForWorker(db, wallet)).map(publicTask) });
  throw new ApiError(400, "view must be open, mine or work");
});

interface CreateBody {
  id: string;
  commitment: string;
  bountyUsdg: string;
  maxAttempts: number;
  deadlineHours: number;
  summary: string;
  /** Terms sealed in the browser: one box for the arbiter, one for the requester's own key. */
  terms: { arbiter: unknown; requester: unknown };
  requesterKey: string;
  /** "contest" for an open contest; omitted for the usual exclusive task. */
  kind?: string;
  /** Contests only: the same terms in the clear, checked against the commitment. */
  publicTerms?: unknown;
  /** Contests only: whole tokens a wallet must hold to submit (a holder-only contest). Omit for every wallet. */
  holderMin?: unknown;
  /** Exclusive tasks: the requester gets the winning exploit after payment. Must match terms.deliverExploit. */
  deliverExploit?: unknown;
}

export const POST = route(async (request: Request) => {
  const requester = await requireWallet();
  const body = await readJson<CreateBody>(request);
  if (!/^[0-9a-f]{16}$/.test(body.id ?? "")) throw new ApiError(400, "id must be 16 hex characters");
  if (!/^0x[0-9a-f]{64}$/.test(body.commitment ?? "")) throw new ApiError(400, "commitment must be 32 bytes of hex");
  amountUnits(String(body.bountyUsdg)); // positive, <= 6 decimals, <= the 50 USDG pilot cap (throws EscrowError -> 422)
  if (!Number.isInteger(body.maxAttempts) || body.maxAttempts < 1 || body.maxAttempts > 10) throw new ApiError(400, "maxAttempts must be 1 to 10");
  if (!Number.isInteger(body.deadlineHours) || body.deadlineHours < 24 || body.deadlineHours > 720) throw new ApiError(400, "deadlineHours must be 24 to 720");
  const summary = String(body.summary ?? "").trim();
  if (summary.length < 3 || summary.length > 280 || /[<>]/.test(summary)) throw new ApiError(400, "summary must be 3 to 280 characters, no < or >");
  if (!isSealingKey(body.requesterKey)) throw new ApiError(400, "requesterKey must be your 1216-byte X-Wing sealing public key (lowercase hex)");
  if (sealingKeyVersion(body.requesterKey) !== 2) throw new ApiError(400, `requesterKey is an X25519 key: it ${FORMAT_V1_REFUSED}`);
  const kind = body.kind ?? "exclusive";
  if (kind !== "exclusive" && kind !== "contest") throw new ApiError(400, "kind must be exclusive or contest");
  let publicTerms: string | undefined;
  let holderMin: string | undefined;
  if (kind === "contest") {
    // v1: the payout runs from the cron with the starter wallet's key, so only that wallet may post contests.
    const starter = starterWallet();
    if (!starter || !isAddressEqual(starter, requester)) throw new ApiError(403, "open contests can only be posted by the Enclaus starter wallet for now");
    publicTerms = contestTermsJson(body.publicTerms, { id: body.id, commitment: body.commitment, bountyUsdg: String(body.bountyUsdg) });
    holderMin = parseHolderMin(body.holderMin);
    // A holder-only contest cannot be checked without the token: refuse to post one the server could not enforce.
    if (holderMin && !tokenAddress()) throw new ApiError(409, "the token address is not set on this server, so a holder-only contest cannot be posted yet");
  } else if (body.publicTerms !== undefined || body.holderMin !== undefined) {
    throw new ApiError(400, "publicTerms and holderMin are only for contests; exclusive terms stay sealed");
  }

  if (body.deliverExploit !== undefined && typeof body.deliverExploit !== "boolean") throw new ApiError(400, "deliverExploit must be true or false");
  const deliverExploit = body.deliverExploit === true;
  if (deliverExploit && kind === "contest") throw new ApiError(400, "deliverExploit is only for exclusive tasks");

  // Limits last, so a malformed request is not counted against the wallet.
  await checkPostLimits(database(), requester);
  const arbiter = await arbiterAttestation();
  if (deliverExploit && !arbiterDelivers(arbiter.version)) throw new ApiError(409, "the arbiter running now cannot hand over exploits yet; post without deliverExploit");
  const arbiterBox = await checkBox(body.terms?.arbiter, [arbiter.sealingPublicKey, arbiter.sealingPublicKeyV2], "terms for the arbiter");
  const requesterBox = await checkBox(body.terms?.requester, body.requesterKey, "terms for the requester");
  requireFormatV2(arbiterBox.box, "terms for the arbiter");
  requireFormatV2(requesterBox.box, "terms for the requester");

  const db = database();
  await createTask(db, { id: body.id, requester, bountyUsdg: String(body.bountyUsdg), maxAttempts: body.maxAttempts, commitment: body.commitment, publicSummary: summary, deadlineHours: body.deadlineHours, kind, publicTerms, holderMin, deliverExploit });
  await addBox(db, { id: arbiterBox.id, task_id: body.id, kind: "terms", attempt: null, recipient: arbiterBox.box.to, body: JSON.stringify(arbiterBox.box), holder: "arbiter" });
  await addBox(db, { id: requesterBox.id, task_id: body.id, kind: "terms", attempt: null, recipient: requesterBox.box.to, body: JSON.stringify(requesterBox.box), holder: "requester" });
  const task = await applyEvent(db, body.id, "publish");
  return NextResponse.json({ task: publicTask(task) }, { status: 201 });
});

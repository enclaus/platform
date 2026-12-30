// Shared pieces for the task API routes: JSON errors, the signed-in wallet, the arbiter's public
// keys, sealed-box validation and the public view of a task (never task content).

import { NextResponse } from "next/server";
import { type Address, isAddressEqual } from "viem";
import { type AnySealedBox, IllegalTransitionError, boxHashAny, recipientIdOf, sealingKeyVersion } from "@enclaus/core";
import { EscrowError } from "@enclaus/escrow";
import { ConflictError, type TaskRow } from "./db";
import { checkAccess } from "./access";
import { LimitError } from "./limits";
import { appEnv, database } from "./env";
import { type Attestation, ArbiterUnavailable, STARTING_MESSAGE, arbiterRequest, currentAttestation, wakeArbiter } from "./enclave";
import { AttestationError } from "@enclaus/core";

export type { Attestation };
import { currentWallet } from "./session";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Wraps a route handler: known errors become JSON with a status; anything else is a 500 without details. */
export function route<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof ApiError) return NextResponse.json({ error: error.message }, { status: error.status });
      if (error instanceof IllegalTransitionError) return NextResponse.json({ error: "that action is not possible in the task's current state" }, { status: 409 });
      if (error instanceof ConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
      if (error instanceof EscrowError) return NextResponse.json({ error: error.message }, { status: 422 });
      if (error instanceof LimitError) return NextResponse.json({ error: error.message }, { status: 429 });
      console.error("api error:", (error as Error).message);
      return NextResponse.json({ error: "internal error" }, { status: 500 });
    }
  };
}

export async function requireWallet(): Promise<Address> {
  const wallet = await currentWallet();
  if (!wallet) throw new ApiError(401, "sign in with your wallet first");
  const access = await checkAccess(wallet);
  if (!access.allowed) throw new ApiError(403, access.message);
  return wallet;
}

export async function readJson<T>(request: Request, maxBytes = 1_500_000): Promise<T> {
  const text = await request.text();
  if (text.length > maxBytes) throw new ApiError(413, "request too large");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(400, "send JSON");
  }
}

/** A call to the arbiter (access token, timeout); null when it cannot be reached. */
export function arbiterFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  return arbiterRequest(appEnv(), path, init);
}

/**
 * Wakes the arbiter's enclave if it is stopped. Throws a 503 that says to retry when it was asleep:
 * nothing (no attempt, no payment) is used by a call that stops here.
 */
export async function requireArbiterAwake(): Promise<void> {
  if (!(await wakeArbiter(appEnv(), database()))) throw new ApiError(503, STARTING_MESSAGE);
}

/** The arbiter's published keys, verified against its enclave attestation. The browser seals to `sealingPublicKey`; escrow attests come from `signer`. */
export async function arbiterAttestation(): Promise<Attestation> {
  try {
    return await currentAttestation(appEnv(), database());
  } catch (error) {
    if (error instanceof ArbiterUnavailable) throw new ApiError(503, error.message);
    if (error instanceof AttestationError) throw new ApiError(503, `the arbiter's enclave attestation did not verify: ${error.message}; nothing will be sealed to it`);
    throw error;
  }
}

/**
 * Checks a sealed box's shape and recipient, and returns its hash (the id it is stored under).
 * Accepts format v1 (X25519) and v2 (X-Wing). `recipients` are the public keys that may open it
 * (e.g. the arbiter's v1 and v2 keys); a v2 box names its recipient by key id, so it matches the
 * key id of a v2 key in the list.
 */
export async function checkBox(box: unknown, recipients: string | (string | null | undefined)[], label: string): Promise<{ box: AnySealedBox; id: string }> {
  const { box: b, id } = await checkBoxShape(box, label);
  const keys = (Array.isArray(recipients) ? recipients : [recipients]).filter((key): key is string => typeof key === "string" && key.length > 0);
  const allowed = await Promise.all(keys.filter((key) => sealingKeyVersion(key) === b.v).map((key) => recipientIdOf(key)));
  if (!allowed.includes(b.to)) throw new ApiError(400, `${label} is not sealed to the right key`);
  return { box: b, id };
}

/**
 * Format v2 (hybrid post-quantum, X-Wing) is required for new sealed data since 2026-12-15 (user's
 * decision; v1 was accepted from old SDKs for the two weeks after v2 shipped on 2026-12-04). v1 boxes
 * already stored still open, and tasks already in progress with a worker's v1 key may finish in v1.
 */
export const FORMAT_V1_REFUSED =
  "uses sealing format v1, which Enclaus no longer accepts for new data: seal with format v2 (X-Wing). Update @enclaus/sdk and @enclaus/mcp to 0.5.0 or later, or use the forms on enclaus.dev";

export function requireFormatV2(box: AnySealedBox, label: string): void {
  if (box.v !== 2) throw new ApiError(400, `${label} ${FORMAT_V1_REFUSED}`);
}

/** Checks only a sealed box's shape (either format) and returns its hash; for boxes whose recipient the server does not know. */
export async function checkBoxShape(box: unknown, label: string): Promise<{ box: AnySealedBox; id: string }> {
  const b = box as AnySealedBox;
  const hex = (value: unknown, bytes?: number) => typeof value === "string" && /^[0-9a-f]+$/.test(value) && (bytes === undefined || value.length === bytes * 2);
  const v1 = b?.v === 1 && b.alg === "X25519-HKDF-SHA256-AES256GCM" && hex(b.epk, 32);
  const v2 = b?.v === 2 && b.alg === "XWING-HKDF-SHA256-AES256GCM" && hex(b.kem, 1120);
  if (!b || !(v1 || v2) || !hex(b.to, 32) || !hex(b.nonce, 12) || !hex(b.ct) || b.ct.length > 1_000_000) {
    throw new ApiError(400, `${label} is not a valid sealed box`);
  }
  return { box: b, id: await boxHashAny(b) };
}

/** A sealing public key of either format (32-byte X25519 or 1216-byte X-Wing, lowercase hex), or false. */
export function isSealingKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]+$/.test(value) && sealingKeyVersion(value) !== null;
}

export function isWallet(a: string | null, b: Address): boolean {
  return a !== null && isAddressEqual(a as Address, b);
}

/** What anyone may see about a task. Sealed content is never part of it. */
export function publicTask(task: TaskRow) {
  return {
    id: task.id,
    kind: task.kind,
    state: task.state,
    requester: task.requester,
    bountyUsdg: task.bounty_usdg,
    maxAttempts: task.max_attempts,
    attemptsUsed: task.attempts_used,
    summary: task.public_summary,
    commitment: task.commitment,
    chainId: task.chain_id,
    deadlineHours: task.deadline_hours,
    agreementId: task.agreement_id,
    agreementExpiresAt: task.agreement_expires_at,
    agreementContract: task.agreement_contract,
    worker: task.worker,
    lockTx: task.lock_tx,
    releaseTx: task.release_tx,
    refundTx: task.refund_tx,
    wonAt: task.won_at,
    /** Contests: whole tokens a wallet must hold to submit, or null when every wallet may. */
    holderMin: task.holder_min,
    /** The requester gets the winning exploit once the worker is paid (docs/tasks). */
    deliverExploit: task.deliver_exploit === 1,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

// Shared pieces for the task API routes: JSON errors, the signed-in wallet, the arbiter's public
// keys, sealed-box validation and the public view of a task (never task content).

import { NextResponse } from "next/server";
import { type Address, isAddressEqual } from "viem";
import { IllegalTransitionError, type SealedBox, boxHash } from "@enclaus/core";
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

/** Checks a sealed box's shape and recipient, and returns its hash (the id it is stored under). */
export async function checkBox(box: unknown, recipient: string, label: string): Promise<{ box: SealedBox; id: string }> {
  const b = box as SealedBox;
  const hex = (value: unknown, bytes?: number) => typeof value === "string" && /^[0-9a-f]+$/.test(value) && (bytes === undefined || value.length === bytes * 2);
  if (!b || b.v !== 1 || b.alg !== "X25519-HKDF-SHA256-AES256GCM" || !hex(b.to, 32) || !hex(b.epk, 32) || !hex(b.nonce, 12) || !hex(b.ct) || b.ct.length > 1_000_000) {
    throw new ApiError(400, `${label} is not a valid sealed box`);
  }
  if (b.to !== recipient.toLowerCase()) throw new ApiError(400, `${label} is not sealed to the right key`);
  return { box: b, id: await boxHash(b) };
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
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

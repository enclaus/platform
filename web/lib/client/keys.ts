"use client";
// The person's sealing keys, derived from one wallet signature: X25519 (format v1) and X-Wing
// (format v2, hybrid post-quantum). The same wallet gives the same keys on any device, so nothing is
// stored and nothing is lost when the browser is cleared.
// Tradeoff: anyone who obtains this exact signature can open what was sealed to the key, so the
// message says where to sign it. The key lives in this tab's memory only.
import type { Address } from "viem";
import { type KeyPair, type XWingKeyPair, sealingKeyFromSignature, sealingKeyMessage, sealingKeyV2FromSignature, sealingSignatureProblem } from "@enclaus/core";
import { walletFor } from "./wallet";

export interface SealingKeys {
  v1: KeyPair;
  v2: XWingKeyPair;
}

const cache = new Map<string, SealingKeys>();

/** Asks the wallet to sign once per tab, then returns the same key pairs. */
export async function unlockKey(address: Address): Promise<SealingKeys> {
  const id = address.toLowerCase();
  const cached = cache.get(id);
  if (cached) return cached;
  const { client, account } = await walletFor(address);
  const message = sealingKeyMessage(address);
  const signature = await client.signMessage({ account, message });
  // Smart accounts: the key must come out the same every time, so check the signature repeats.
  let problem = sealingSignatureProblem(signature);
  if (problem === "check-again") problem = sealingSignatureProblem(signature, await client.signMessage({ account, message }));
  if (problem) throw new Error(problem);
  const keys = { v1: await sealingKeyFromSignature(signature), v2: await sealingKeyV2FromSignature(signature) };
  cache.set(id, keys);
  return keys;
}

/** The arbiter's sealing keys as /api/arbiter returns them. */
export interface ArbiterKeys {
  sealingPublicKey: string;
  sealingPublicKeyV2?: string | null;
}

/**
 * Format v2 is used only once the arbiter advertises an X-Wing key: an older arbiter cannot open v2
 * boxes or read a v2 requester key. Returns the arbiter key to seal to and our matching public key.
 */
export function sealingPlan(arbiter: ArbiterKeys, keys: SealingKeys): { arbiterKey: string; ownKey: string } {
  return arbiter.sealingPublicKeyV2
    ? { arbiterKey: arbiter.sealingPublicKeyV2, ownKey: keys.v2.publicKey }
    : { arbiterKey: arbiter.sealingPublicKey, ownKey: keys.v1.publicKey };
}

"use client";
// The person's sealing key (X25519), derived from one wallet signature: the same wallet gives the
// same key on any device, so nothing is stored and nothing is lost when the browser is cleared.
// Tradeoff: anyone who obtains this exact signature can open what was sealed to the key, so the
// message says where to sign it. The key lives in this tab's memory only.
import type { Address } from "viem";
import { type KeyPair, sealingKeyFromSignature, sealingKeyMessage, sealingSignatureProblem } from "@enclaus/core";
import { walletFor } from "./wallet";

const cache = new Map<string, KeyPair>();

/** Asks the wallet to sign once per tab, then returns the same key pair. */
export async function unlockKey(address: Address): Promise<KeyPair> {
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
  const pair = await sealingKeyFromSignature(signature);
  cache.set(id, pair);
  return pair;
}

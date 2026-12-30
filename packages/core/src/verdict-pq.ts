// Post-quantum verdict signatures (PQ Part 2, docs/plan-pq-v3.md): an ML-DSA-65 signature next to the
// EIP-712 one. If secp256k1 ever falls, anyone could forge "the arbiter said condition-true"; this second
// signature keeps old verdicts checkable. Money does not depend on it: escrow release is still the
// arbiter's secp256k1 attest() transaction, so this is evidence for people and tools only.
//
// What is signed: the canonical verdict bytes, i.e. JSON of verdictToJson(verdict) with keys sorted
// and no spaces, under the ML-DSA context string "enclaus/verdict/v1". Absent optional fields (worker)
// are left out, so the bytes match whatever the EIP-712 type covers.
//
// ML-DSA comes from @noble/post-quantum (pure JS, self-audited by its author, no third-party audit
// as of 0.7.1). Signing is hedged (randomized), so two signatures of one verdict differ; both verify.

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { type Verdict, verdictToJson } from "./verdict.ts";

export const VERDICT_PQ_CONTEXT = "enclaus/verdict/v1";
/** ML-DSA-65 sizes in bytes (FIPS 204). */
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SIGNATURE_BYTES = 3309;

export interface MlDsaKeyPair {
  /** Public key, hex without 0x (1952 bytes). */
  publicKey: string;
  secretKey: Uint8Array;
}

/** The same key pair for the same 32-byte seed (the enclave derives the seed from its key service). */
export function mlDsaKeyPairFromSeed(seed: Uint8Array): MlDsaKeyPair {
  if (seed.length !== 32) throw new TypeError("the ML-DSA seed must be 32 bytes");
  const keys = ml_dsa65.keygen(seed);
  return { publicKey: toHex(keys.publicKey), secretKey: keys.secretKey };
}

/** The exact bytes that are signed: sorted-key JSON of the verdict, UTF-8. */
export function verdictPqBytes(verdict: Verdict): Uint8Array {
  const json = verdictToJson(verdict) as unknown as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(json).sort()) if (json[key] !== undefined) sorted[key] = json[key];
  return new TextEncoder().encode(JSON.stringify(sorted));
}

/** ML-DSA-65 signature over the verdict, hex without 0x. */
export function signVerdictPq(verdict: Verdict, secretKey: Uint8Array): string {
  return signPq(verdictPqBytes(verdict), secretKey, VERDICT_PQ_CONTEXT);
}

/** ML-DSA-65 over exact bytes under a context string, hex without 0x. Each kind of message has its own context. */
export function signPq(bytes: Uint8Array, secretKey: Uint8Array, context: string): string {
  return toHex(ml_dsa65.sign(bytes, secretKey, { context: new TextEncoder().encode(context) }));
}

/** True if `signature` (hex) is a valid ML-DSA-65 signature of the verdict by `publicKey` (hex). Never throws. */
export function verifyVerdictPq(verdict: Verdict, signature: string, publicKey: string): boolean {
  try {
    return verifyPq(verdictPqBytes(verdict), signature, publicKey, VERDICT_PQ_CONTEXT);
  } catch {
    return false; // a malformed verdict has no bytes to check
  }
}

/** True if `signature` (hex) is valid for these bytes, key (hex) and context. Never throws. */
export function verifyPq(bytes: Uint8Array, signature: string, publicKey: string, context: string): boolean {
  try {
    const sig = fromHex(signature);
    const key = fromHex(publicKey);
    if (sig.length !== MLDSA65_SIGNATURE_BYTES || key.length !== MLDSA65_PUBLIC_KEY_BYTES) return false;
    return ml_dsa65.verify(sig, bytes, key, { context: new TextEncoder().encode(context) });
  } catch {
    return false;
  }
}

function toHex(bytes: Uint8Array): string {
  // No Buffer: this file also runs in the browser (the public proof page).
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(clean)) throw new TypeError("not hex");
  return Uint8Array.from(clean.match(/../g) ?? [], (byte) => parseInt(byte, 16));
}

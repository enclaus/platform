// Both verdict signatures, checked before anything is recorded. The EIP-712 one (secp256k1) always;
// the ML-DSA-65 one (post-quantum, arbiter 0.6.0) whenever the verified attestation carries an ML-DSA
// key, so once the enclave advertises it, a verdict without a valid PQ signature is refused.
import { type Verdict, verifyVerdict, verifyVerdictPq } from "@enclaus/core";
import type { Hex } from "viem";

export interface VerdictSigner {
  signer: `0x${string}`;
  /** From the verified attestation; absent for arbiters before 0.6.0. */
  verdictPublicKeyPq?: string | null;
}

/** The PQ signature to store (hex), or null when the arbiter has no ML-DSA key. False when a required signature is missing or wrong. */
export async function checkVerdictSignatures(verdict: Verdict, signature: unknown, pqSignature: unknown, arbiter: VerdictSigner): Promise<{ pqSignature: string | null } | false> {
  if (typeof signature !== "string") return false;
  if (!(await verifyVerdict(verdict, signature as Hex, arbiter.signer).catch(() => false))) return false;
  if (!arbiter.verdictPublicKeyPq) return { pqSignature: null };
  if (typeof pqSignature !== "string" || !verifyVerdictPq(verdict, pqSignature, arbiter.verdictPublicKeyPq)) return false;
  return { pqSignature: pqSignature.replace(/^0x/, "").toLowerCase() };
}

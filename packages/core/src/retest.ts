// The signed result of a retest: does the exploit that was paid for still work on the fixed code?
// Plan: docs/plan-retest.md.
//
// A Retest is its own EIP-712 type, and its post-quantum signature has its own context, so neither can
// ever pass for a verdict. Nothing pays out on a retest.

import { type Address, type Hex, type TypedDataDefinition, isHex, size, verifyTypedData } from "viem";
import { canonicalJson, termsCommitment } from "./commitment.ts";
import { type ArbiterMode, VERDICT_DOMAIN } from "./verdict.ts";
import { signPq, verifyPq } from "./verdict-pq.ts";

/** Same meaning as RetestResult in packages/runner, which decides it. */
export const RETEST_RESULTS = ["still-works", "stopped", "not-comparable", "not-tested"] as const;
export type RetestOutcome = (typeof RETEST_RESULTS)[number];

/** Highest retest number the arbiter accepts. The app allows far fewer per task. */
export const MAX_RETEST_NUMBER = 100;

/** The sealed fix (JSON inside the "fix:<taskId>:<number>" box). */
export interface FixSubmission {
  v: 1;
  /** The whole fixed source, with the same Scenario as the original. */
  source: string;
  /** 32 random bytes: with it, the team can later show that the code it published is the code tested. */
  salt: Hex;
}

/** The public, signed part of a retest. What changed and why is sealed to the requester. */
export interface Retest {
  taskId: string;
  /** The paid attempt whose exploit was run. */
  attempt: number;
  number: number;
  result: RetestOutcome;
  /** boxHash of the terms, exploit and fix boxes the arbiter opened. */
  termsHash: Hex;
  exploitHash: Hex;
  fixHash: Hex;
  /** Salted commitment to the fixed source (fixCommitment). */
  fixCommitment: Hex;
  mode: ArbiterMode;
  issuedAt: bigint;
}

export const RETEST_TYPES = {
  Retest: [
    { name: "taskId", type: "string" },
    { name: "attempt", type: "uint32" },
    { name: "number", type: "uint32" },
    { name: "result", type: "string" },
    { name: "termsHash", type: "bytes32" },
    { name: "exploitHash", type: "bytes32" },
    { name: "fixHash", type: "bytes32" },
    { name: "fixCommitment", type: "bytes32" },
    { name: "mode", type: "string" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

export const RETEST_PQ_CONTEXT = "enclaus/retest/v1";

/** Throws if the opened fix is malformed. */
export function validateFix(fix: FixSubmission): void {
  if (fix?.v !== 1) throw new TypeError("fix.v must be 1");
  if (typeof fix.source !== "string" || fix.source.length === 0 || fix.source.length > 200_000) throw new TypeError("fix.source must be 1 to 200,000 characters");
  if (!isHex(fix.salt) || size(fix.salt) !== 32) throw new TypeError("fix.salt must be 32 bytes of hex");
}

/** Without the salt this hash does not let anyone test guesses about private code. */
export function fixCommitment(source: string, salt: Hex): Hex {
  return termsCommitment({ kind: "fix", source }, salt);
}

export function retestTypedData(retest: Retest): TypedDataDefinition {
  return { domain: VERDICT_DOMAIN, types: RETEST_TYPES, primaryType: "Retest", message: { ...retest } } as TypedDataDefinition;
}

export function verifyRetest(retest: Retest, signature: Hex, signer: Address): Promise<boolean> {
  return verifyTypedData({ address: signer, signature, ...retestTypedData(retest) });
}

export type RetestJson = Omit<Retest, "issuedAt"> & { issuedAt: string };

export function retestToJson(retest: Retest): RetestJson {
  return { ...retest, issuedAt: retest.issuedAt.toString() };
}

export function retestFromJson(json: RetestJson): Retest {
  return { ...json, issuedAt: BigInt(json.issuedAt) };
}

const pqBytes = (retest: Retest) => new TextEncoder().encode(canonicalJson(retestToJson(retest)));

/** ML-DSA-65 signature over the retest, hex without 0x. */
export function signRetestPq(retest: Retest, secretKey: Uint8Array): string {
  return signPq(pqBytes(retest), secretKey, RETEST_PQ_CONTEXT);
}

export function verifyRetestPq(retest: Retest, signature: string, publicKey: string): boolean {
  return verifyPq(pqBytes(retest), signature, publicKey, RETEST_PQ_CONTEXT);
}

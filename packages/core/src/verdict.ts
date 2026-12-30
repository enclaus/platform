// What the requester seals (task terms) and what the arbiter signs (the verdict).
// The verdict is EIP-712 typed data so anyone (the web app, a worker, a contract later) can check
// it was signed by the arbiter key named in the attestation, without trusting our server.

import { type Address, type Hex, type TypedDataDefinition, verifyTypedData } from "viem";
import { termsCommitment } from "./commitment.ts";
import type { Condition } from "./conditions.ts";
import { sealingKeyVersion } from "./sealing-v2.ts";

export const ARBITER_CHAIN_ID = 4663; // Robinhood Chain

/** The sealed task terms (JSON inside the "task-terms:<taskId>" box). */
export interface TaskTerms {
  v: 1;
  taskId: string;
  target:
    | { kind: "source"; source: string; scenarioEth: string }
    | { kind: "fork"; address: Address; blockNumber: string };
  condition: Condition;
  bountyUsdg: string;
  maxAttempts: number;
  /** The requester's X25519 public key (hex): the verdict details are sealed to it. */
  requesterKey: string;
  /**
   * The random salt of the on-chain commitment. Sealed with the terms so the arbiter can recompute
   * the commitment from what it opened, and only attest to an agreement that commits to these terms.
   */
  salt: Hex;
  /**
   * Open contest (docs/plan-open-contest.md): any wallet may submit, attempts are numbered across all
   * wallets with no task-wide cap, and the payee is the verdict's worker. Bound by the commitment, so
   * an exclusive task cannot be judged as a contest. Absent for exclusive tasks.
   */
  contest?: true;
  /**
   * The requester gets the winning exploit, sealed to them, once the worker is paid, and may retest fixes
   * with it (docs/plan-retest.md). Shown to workers before they ask for the task, and bound by the
   * commitment. Absent for tasks posted before this rule: their exploits stay with the arbiter.
   */
  deliverExploit?: true;
}

/** Highest attempt number the arbiter accepts for a contest (attempts are counted across wallets). */
export const MAX_CONTEST_ATTEMPT = 100_000;

/** The commitment for a set of terms: termsCommitment(terms without the salt, salt). */
export function commitmentOfTerms(terms: TaskTerms): Hex {
  const { salt, ...rest } = terms;
  return termsCommitment(rest as unknown as Record<string, unknown>, salt);
}

export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Throws if the terms are malformed. The arbiter runs this right after opening the box. */
export function validateTerms(terms: TaskTerms, taskId: string): void {
  if (terms?.v !== 1) throw new TypeError("terms.v must be 1");
  if (terms.taskId !== taskId) throw new TypeError("terms.taskId does not match the task");
  if (!TASK_ID.test(terms.taskId)) throw new TypeError("terms.taskId is not a valid id");
  if (sealingKeyVersion(terms.requesterKey ?? "") === null) throw new TypeError("terms.requesterKey must be a sealing public key (32-byte X25519 or 1216-byte X-Wing, hex)");
  if (terms.contest !== undefined && terms.contest !== true) throw new TypeError("terms.contest must be true or absent");
  if (terms.deliverExploit !== undefined && terms.deliverExploit !== true) throw new TypeError("terms.deliverExploit must be true or absent");
  if (terms.deliverExploit && terms.contest) throw new TypeError("terms.deliverExploit is for exclusive tasks, not contests");
  if (!Number.isInteger(terms.maxAttempts) || terms.maxAttempts < 1 || terms.maxAttempts > 10) throw new TypeError("terms.maxAttempts must be 1 to 10");
  if (!/^\d+(\.\d{1,6})?$/.test(terms.bountyUsdg ?? "")) throw new TypeError("terms.bountyUsdg must be a decimal amount");
  if (!/^0x[0-9a-f]{64}$/.test(terms.salt ?? "")) throw new TypeError("terms.salt must be 32 bytes of lowercase hex");
  const target = terms.target;
  if (target?.kind === "source") {
    if (typeof target.source !== "string" || target.source.length === 0 || target.source.length > 200_000) throw new TypeError("terms.target.source must be 1 to 200,000 characters");
    if (!/^\d+(\.\d+)?$/.test(target.scenarioEth)) throw new TypeError("terms.target.scenarioEth must be a decimal ETH amount");
  } else if (target?.kind === "fork") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(target.address)) throw new TypeError("terms.target.address is not an address");
    if (!/^\d+$/.test(target.blockNumber)) throw new TypeError("terms.target.blockNumber must be a block number");
    // On a fork of the live chain the attacker can gain funds by trading or arbitrage that has nothing
    // to do with the target, so "funds-leave" would pay for no bug. Fork tasks use conditions tied to
    // the target (target-loses, role-taken, invariant).
    if (terms.condition?.template === "funds-leave") throw new TypeError("terms.condition: funds-leave cannot be used on a deployed contract (fork); use target-loses");
  } else {
    throw new TypeError("terms.target.kind must be source or fork");
  }
}

export type ArbiterMode = "SIMULATED" | "TDX";

/** The public, signed part of a verdict. Details (runs, readings) are sealed to the requester. */
export interface Verdict {
  taskId: string;
  attempt: number;
  outcome: string;
  /** boxHash of the terms box the arbiter opened. */
  termsHash: Hex;
  /** boxHash of the exploit box the arbiter opened. */
  exploitHash: Hex;
  /** The on-chain commitment recomputed from the terms the arbiter opened (commitmentOfTerms). */
  commitment: Hex;
  mode: ArbiterMode;
  issuedAt: bigint;
  /**
   * The wallet that submitted this attempt. Set by arbiters from version 0.2.0 on; the arbiter then
   * releases only to an agreement whose payee is this wallet. Older verdicts have no worker and
   * are signed with the original type (VERDICT_TYPES_V1).
   */
  worker?: Address;
}

export const VERDICT_DOMAIN = { name: "Enclaus Arbiter", version: "1", chainId: ARBITER_CHAIN_ID } as const;

/** The original verdict type, without the worker. Kept so verdicts signed before arbiter 0.2.0 still verify. */
export const VERDICT_TYPES_V1 = {
  Verdict: [
    { name: "taskId", type: "string" },
    { name: "attempt", type: "uint32" },
    { name: "outcome", type: "string" },
    { name: "termsHash", type: "bytes32" },
    { name: "exploitHash", type: "bytes32" },
    { name: "commitment", type: "bytes32" },
    { name: "mode", type: "string" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

/** The verdict type with the worker (arbiter 0.2.0 and later). */
export const VERDICT_TYPES = {
  Verdict: [...VERDICT_TYPES_V1.Verdict, { name: "worker", type: "address" }],
} as const;

/** The typed data to sign or verify: the worker type when the verdict names a worker, else the original. */
// Typed as the plain TypedDataDefinition: the two shapes differ, and viem cannot infer a union of them.
export function verdictTypedData(verdict: Verdict): TypedDataDefinition {
  if (verdict.worker === undefined) {
    const { worker: _unused, ...message } = verdict;
    return { domain: VERDICT_DOMAIN, types: VERDICT_TYPES_V1, primaryType: "Verdict", message } as TypedDataDefinition;
  }
  return { domain: VERDICT_DOMAIN, types: VERDICT_TYPES, primaryType: "Verdict", message: { ...verdict } } as TypedDataDefinition;
}

/** True if `signature` over `verdict` comes from `signer`. */
export function verifyVerdict(verdict: Verdict, signature: Hex, signer: Address): Promise<boolean> {
  return verifyTypedData({ address: signer, signature, ...verdictTypedData(verdict) });
}

/** A JSON-safe copy (bigints as strings) for sending verdicts over HTTP. */
export function verdictToJson(verdict: Verdict): Omit<Verdict, "issuedAt"> & { issuedAt: string } {
  return { ...verdict, issuedAt: verdict.issuedAt.toString() };
}

export function verdictFromJson(json: Omit<Verdict, "issuedAt"> & { issuedAt: string }): Verdict {
  return { ...json, issuedAt: BigInt(json.issuedAt) };
}

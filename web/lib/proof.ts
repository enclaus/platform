// Public proof of a paid task (/proof/<id> and /api/tasks/<id>/proof): every public step from the
// sealed terms to the payout, rendered on the server so checkers without a wallet or JavaScript can
// read it. Only hashes, transactions, wallets and the signed verdict are shown; nothing sealed.
//
// Which tasks get a page: paid tasks posted by one of Enclaus's public wallets (PROOF_REQUESTERS,
// listed on /docs/verify). Other requesters may not want their task showcased; an opt-in comes later.
import { type Address, type Hex, getAddress, recoverTypedDataAddress } from "viem";
import { type Verdict, verdictFromJson, verdictTypedData, verifyVerdictPq } from "@enclaus/core";
import type { Db, TaskRow } from "./db";
import { getTask } from "./db";
import { verifiedVerdictKeyPq } from "./enclave";

/** Requester wallets whose paid tasks get a public proof page. Public Enclaus wallets only. */
export const PROOF_REQUESTERS: Address[] = [
  "0x31980E39d8Eb56F2C6407d926D320e221d431880", // test agent / starter tasks, listed on /docs/verify
];

/** Arbiter signers we published (arbiter/enclave/PUBLISHED.md and /docs/verify). */
export const KNOWN_SIGNERS: Record<string, { label: string; enclave: boolean }> = {
  "0x1ae6224cff15994ed0df927c52e022ee070ac254": { label: "Intel TDX enclave", enclave: true },
  "0x29f0ab17e59fc909289d68d7fb188c6d85b3f5b3": { label: "earlier arbiter, outside an enclave", enclave: false },
};

/** Bull's agreement contract before 2026-12-01; tasks finished before then have no contract stored. */
const EARLIER_AGREEMENT_CONTRACT = "0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6";

export interface AttemptRow {
  attempt: number;
  worker: string;
  outcome: string | null;
  verdict_json: string | null;
  signature: string | null;
  /** ML-DSA-65 signature (hex), arbiter 0.6.0 and later. */
  pq_signature?: string | null;
  created_at: number;
}

export interface TaskProof {
  taskId: string;
  summary: string;
  bountyUsdg: string;
  postedAt: number;
  checkedAt: number;
  paidAt: number;
  requester: Address;
  worker: Address;
  commitment: Hex;
  escrow: { contract: Address; agreementId: string; lockTx: Hex; releaseTx: Hex };
  verdict: Omit<Verdict, "issuedAt"> & { issuedAt: string };
  signature: Hex;
  attempt: number;
  maxAttempts: number;
  /** The address recovered from the signature, and whether it is a signer we published. */
  signer: { address: Address; label: string | null; enclave: boolean };
  /** The verdict's commitment equals the task's commitment (the one the escrow agreement holds). */
  commitmentMatches: boolean;
  /**
   * The post-quantum signature, when the verdict has one. `valid` is checked against the ML-DSA key of
   * the last attestation this app verified (null when no such key is known yet).
   */
  pq: { signature: string; publicKey: string | null; valid: boolean | null } | null;
}

export function proofEligible(task: TaskRow): boolean {
  return task.state === "paid" && PROOF_REQUESTERS.some((wallet) => wallet.toLowerCase() === task.requester.toLowerCase());
}

/** Builds the proof from the stored rows, or null when the task has no public proof. */
export async function buildProof(task: TaskRow, attempt: AttemptRow | null, verdictKeyPq: string | null = null): Promise<TaskProof | null> {
  if (!proofEligible(task) || !attempt?.verdict_json || !attempt.signature || attempt.outcome !== "condition-true") return null;
  if (!task.worker || !task.agreement_id || !task.lock_tx || !task.release_tx) return null;
  const json = JSON.parse(attempt.verdict_json) as TaskProof["verdict"];
  if (json.taskId !== task.id) return null;
  const signature = attempt.signature as Hex;
  const recovered = await recoverTypedDataAddress({ ...verdictTypedData(verdictFromJson(json)), signature });
  const known = KNOWN_SIGNERS[recovered.toLowerCase()];
  return {
    taskId: task.id,
    summary: task.public_summary,
    bountyUsdg: task.bounty_usdg,
    postedAt: task.created_at,
    checkedAt: attempt.created_at,
    paidAt: task.updated_at,
    requester: getAddress(task.requester),
    worker: getAddress(task.worker),
    commitment: task.commitment as Hex,
    escrow: {
      contract: getAddress(task.agreement_contract ?? EARLIER_AGREEMENT_CONTRACT),
      agreementId: task.agreement_id,
      lockTx: task.lock_tx as Hex,
      releaseTx: task.release_tx as Hex,
    },
    verdict: json,
    signature,
    attempt: attempt.attempt,
    maxAttempts: task.max_attempts,
    signer: { address: recovered, label: known?.label ?? null, enclave: known?.enclave ?? false },
    commitmentMatches: json.commitment.toLowerCase() === task.commitment.toLowerCase(),
    pq: attempt.pq_signature
      ? {
          signature: attempt.pq_signature,
          publicKey: verdictKeyPq,
          valid: verdictKeyPq ? verifyVerdictPq(verdictFromJson(json), attempt.pq_signature, verdictKeyPq) : null,
        }
      : null,
  };
}

export async function taskProof(db: Db, id: string): Promise<TaskProof | null> {
  if (!/^[0-9a-f]{16}$/.test(id)) return null;
  const task = await getTask(db, id);
  if (!task || !proofEligible(task) || task.winning_attempt === null) return null;
  const attempt = await db
    .prepare("SELECT attempt, worker, outcome, verdict_json, signature, pq_signature, created_at FROM attempts WHERE task_id = ? AND attempt = ?")
    .bind(id, task.winning_attempt)
    .first<AttemptRow>();
  return buildProof(task, attempt, attempt?.pq_signature ? await verifiedVerdictKeyPq(db) : null);
}

/** Task ids that have a proof page, for links from /stats. */
export async function proofTaskIds(db: Db): Promise<Set<string>> {
  const marks = PROOF_REQUESTERS.map(() => "?").join(",");
  const rows = await db
    .prepare(`SELECT id FROM tasks WHERE state = 'paid' AND lower(requester) IN (${marks})`)
    .bind(...PROOF_REQUESTERS.map((wallet) => wallet.toLowerCase()))
    .all<{ id: string }>();
  return new Set(rows.results.map((row) => row.id));
}

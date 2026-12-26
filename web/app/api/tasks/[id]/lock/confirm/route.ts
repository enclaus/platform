// POST /api/tasks/:id/lock/confirm { txHash, workerTerms }   requester: after sending the lock
// transactions, prove it. The server reads the receipt from the chain itself and checks payer, payee,
// amount and terms hash before the task counts as locked, then the createAgreement call itself for
// what the event leaves out (one attest condition by our arbiter, an expiry no earlier than the task's
// deadline), and that no other task already counts this agreement. The requester also hands over the terms
// sealed to the worker's key (sealed in the browser), so the worker can read them.
import { NextResponse } from "next/server";
import type { Address, Hex } from "viem";
import { createdAgreementFromReceipt, verifyAgreementCall, verifyCreatedAgreement } from "@enclaus/escrow";
import { ApiError, arbiterAttestation, checkBox, isWallet, publicTask, readJson, requireFormatV2, requireWallet, route } from "@/lib/api";
import { chainClient } from "@/lib/chain";
import { addBox, applyEvent, getTask } from "@/lib/db";
import { database } from "@/lib/env";

const LOCK_EXPIRY_SLACK_SECONDS = 30 * 60;

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const body = await readJson<{ txHash?: string; workerTerms?: unknown }>(request);
  if (!/^0x[0-9a-f]{64}$/i.test(body.txHash ?? "")) throw new ApiError(400, "txHash is required");
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet)) throw new ApiError(403, "only the requester can confirm the lock");
  if (task.state !== "requested" || !task.worker || !task.worker_key) throw new ApiError(409, "the task is not waiting for a lock");
  const workerTerms = await checkBox(body.workerTerms, [task.worker_key, task.worker_key_v2], "terms for the worker");
  // A worker that sent an X-Wing key gets format v2; only requests made before v2 became required (no v2 key) finish in v1.
  if (task.worker_key_v2) requireFormatV2(workerTerms.box, "terms for the worker");

  const client = chainClient();
  const receipt = await client.getTransactionReceipt({ hash: body.txHash as Hex }).catch(() => null);
  if (!receipt) throw new ApiError(404, "transaction not found yet; wait for it to be mined and try again");
  const created = createdAgreementFromReceipt(receipt);
  verifyCreatedAgreement(created, { payer: wallet, payee: task.worker as Address, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex });
  const [transaction, block, arbiter] = await Promise.all([
    client.getTransaction({ hash: body.txHash as Hex }),
    client.getBlock({ blockNumber: receipt.blockNumber }),
    arbiterAttestation(),
  ]);
  // Slack for the time between /lock/prepare (which set the expiry) and the block that mined it.
  const minExpiry = block.timestamp + BigInt(task.deadline_hours * 3600) - BigInt(LOCK_EXPIRY_SLACK_SECONDS);
  verifyAgreementCall(transaction, created, { arbiter: arbiter.signer, minExpiry });
  const reused = await db
    .prepare("SELECT id FROM tasks WHERE id != ? AND (lock_tx = ? OR (agreement_contract = ? AND agreement_id = ?)) LIMIT 1")
    .bind(id, body.txHash!.toLowerCase(), created.contract, created.id.toString())
    .first();
  if (reused) throw new ApiError(409, "this agreement already locks another task");

  await addBox(db, { id: workerTerms.id, task_id: id, kind: "terms", attempt: null, recipient: workerTerms.box.to, body: JSON.stringify(workerTerms.box), holder: "worker" });
  const locked = await applyEvent(db, id, "lock", { agreement_id: created.id.toString(), agreement_expires_at: Number(created.expiry), agreement_contract: created.contract, lock_tx: body.txHash!.toLowerCase() });
  return NextResponse.json({ task: publicTask(locked) });
});

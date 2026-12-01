// POST /api/tasks/:id/refund { txHash }   requester or worker: after the agreement expired, someone
// sent Bull's refund(id) (the requester, from the task page). The server reads the transaction and
// its receipt itself and marks the task refunded only if the USDG went back to the requester.
import { NextResponse } from "next/server";
import type { Address, Hex } from "viem";
import { FUNDED_STATES } from "@enclaus/core";
import { verifyRefund } from "@enclaus/escrow";
import { ApiError, isWallet, publicTask, readJson, requireWallet, route } from "@/lib/api";
import { chainClient } from "@/lib/chain";
import { applyEvent, getTask } from "@/lib/db";
import { database } from "@/lib/env";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const body = await readJson<{ txHash?: string }>(request);
  if (!/^0x[0-9a-f]{64}$/i.test(body.txHash ?? "")) throw new ApiError(400, "txHash is required");
  const db = database();
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet) && !isWallet(task.worker, wallet)) throw new ApiError(403, "only the requester or the worker can record a refund");
  if (!FUNDED_STATES.has(task.state) || !task.agreement_id || !task.agreement_expires_at) throw new ApiError(409, "this task has no locked escrow to refund");
  if (Math.floor(Date.now() / 1000) < task.agreement_expires_at) throw new ApiError(409, "the escrow has not expired yet");

  const client = chainClient();
  const hash = body.txHash as Hex;
  const [tx, receipt] = await Promise.all([client.getTransaction({ hash }).catch(() => null), client.getTransactionReceipt({ hash }).catch(() => null)]);
  if (!tx || !receipt) throw new ApiError(404, "transaction not found yet; wait for it to be mined and try again");
  verifyRefund({ to: tx.to, input: tx.input }, receipt, { agreementId: BigInt(task.agreement_id), payer: task.requester as Address, amountUsdg: task.bounty_usdg, contract: (task.agreement_contract ?? undefined) as Address | undefined });

  const refunded = await applyEvent(db, id, "deadlinePassed", { refund_tx: hash.toLowerCase() });
  return NextResponse.json({ task: publicTask(refunded) });
});

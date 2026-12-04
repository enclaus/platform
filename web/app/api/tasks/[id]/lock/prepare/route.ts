// POST /api/tasks/:id/lock/prepare   requester: get the two transactions that lock the bounty with the
// requesting worker as payee. Built by Bull's API, verified field by field before they are returned.
import { NextResponse } from "next/server";
import type { Address, Hex } from "viem";
import { prepareAgreement } from "@enclaus/escrow";
import { ApiError, arbiterAttestation, isWallet, requireWallet, route } from "@/lib/api";
import { getTask } from "@/lib/db";
import { database } from "@/lib/env";

const MAX_FEE_WEI = 10n ** 15n; // 0.001 ETH; Bull's fee for 50 USDG is ~0.00015 ETH

export const POST = route(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const wallet = await requireWallet();
  const task = await getTask(database(), id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet)) throw new ApiError(403, "only the requester can lock the bounty");
  if (task.state !== "requested" || !task.worker) throw new ApiError(409, "a worker must request the task first");

  const arbiter = await arbiterAttestation();
  const prepared = await prepareAgreement(
    { payer: wallet, payee: task.worker as Address, arbiter: arbiter.signer, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex, expiryHours: task.deadline_hours },
    { maxFeeWei: MAX_FEE_WEI, now: BigInt(Math.floor(Date.now() / 1000)) },
  );
  return NextResponse.json({
    steps: prepared.steps.map((step) => ({ to: step.to, data: step.data, value: step.value.toString() })),
    feeWei: prepared.feeWei.toString(),
    expiresAt: prepared.expiresAt.toString(),
    payee: task.worker,
    workerKey: task.worker_key,
    /** Format v2 (X-Wing) key when the worker gave one: current clients seal the terms to this one. */
    workerKeyV2: task.worker_key_v2,
  });
});

// Settlement: the only place the arbiter touches the chain.
//
// When the arbiter signs a "condition-true" verdict it records { taskId, attempt, commitment } in a
// small JSON file next to its keys. Later, /attest pays out only for such a record:
//   1. read the lock transaction from the chain and decode its AgreementCreated event,
//   2. check the agreement id matches and its terms hash commits to the SAME terms the arbiter opened
//      (keccak256("enclaus:" + commitment), the commitment the arbiter recomputed itself), and, when
//      the verdict named the submitting wallet, that the agreement pays exactly that wallet,
//   3. send attest(id, 0) from the arbiter's signer, then release(id).
// Each transaction hash is recorded the moment it is sent, before waiting for its receipt. A retry after
// an RPC timeout or a crash looks up that same transaction instead of sending a second one (a second
// attest or release would revert and leave the settlement stuck for good).

import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { type Address, type Hex, type PrivateKeyAccount, type TransactionReceipt, TransactionNotFoundError, isAddressEqual, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { type Tx, attestTx, createdAgreementFromReceipt, expectedTermsHash, releaseTx } from "@enclaus/escrow";

export interface SettlementRecord {
  taskId: string;
  attempt: number;
  commitment: Hex;
  /** The submitting wallet signed into the verdict (arbiter 0.2.0+). Release goes only to this payee. */
  worker?: Address;
  /** boxHash of the terms and exploit boxes that were judged (arbiter 0.7.0+): only these can be delivered or retested. */
  termsHash?: Hex;
  exploitHash?: Hex;
  verdictAt: string;
  agreementId?: string;
  /** Set once the attest is mined and succeeded. */
  attestTx?: Hex;
  /** Set once the release is mined and succeeded. */
  releaseTx?: Hex;
  /** Sent but not yet seen mined: a retry looks these up instead of sending again. */
  attestPending?: Hex;
  releasePending?: Hex;
  /** The Bull contract the agreement lives on (read from the lock receipt). */
  agreementContract?: Hex;
}

export class SettlementError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** File-backed store of condition-true verdicts awaiting (or done with) settlement. */
export class SettlementStore {
  private records: Record<string, SettlementRecord>;
  private file: string;

  constructor(file: string) {
    this.file = file;
    this.records = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  static key(taskId: string, attempt: number) {
    return `${taskId}:${attempt}`;
  }

  get(taskId: string, attempt: number): SettlementRecord | undefined {
    return this.records[SettlementStore.key(taskId, attempt)];
  }

  async put(record: SettlementRecord): Promise<void> {
    this.records[SettlementStore.key(record.taskId, record.attempt)] = record;
    // Write to a temp file, then rename: a crash mid-write never leaves a half file.
    await writeFile(`${this.file}.tmp`, JSON.stringify(this.records, null, 2), { mode: 0o600 });
    await rename(`${this.file}.tmp`, this.file);
  }
}

export interface SettleRequest {
  taskId: string;
  attempt: number;
  agreementId: string;
  lockTxHash: Hex;
}

/** Throws unless the agreement is the one asked for, commits to the judged terms and pays the winner. */
export function checkAgreementForRecord(created: { id: bigint; payee: Address; termsHash: Hex }, record: SettlementRecord, agreementId: string): void {
  if (created.id.toString() !== agreementId) throw new SettlementError(400, "the lock transaction created a different agreement");
  if (created.termsHash !== expectedTermsHash(record.commitment)) throw new SettlementError(400, "that agreement does not commit to the terms this arbiter checked");
  if (record.worker && !isAddressEqual(created.payee, record.worker)) throw new SettlementError(400, "that agreement does not pay the wallet that won");
}

/** Where a sent transaction stands. "unknown" means the RPC could not say: never resend on that. */
export type TxStatus = "success" | "reverted" | "pending" | "missing" | "unknown";

/** The chain operations settle() needs, so tests can drive every failure. */
export interface SettleChain {
  lockReceipt(hash: Hex): Promise<TransactionReceipt | null>;
  send(tx: Tx): Promise<Hex>;
  /** Waits a bounded time for the receipt, then reports where the transaction stands. */
  status(hash: Hex): Promise<TxStatus>;
  /** True when the transaction, sent now from the signer, would not revert (eth_call); false on a revert or any error. */
  wouldSucceed(tx: Tx): Promise<boolean>;
}

export function rpcSettleChain(signer: PrivateKeyAccount, rpcUrl: string, waitMs = 90_000): SettleChain {
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 500 });
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account: signer });
  return {
    lockReceipt: (hash) => publicClient.getTransactionReceipt({ hash }).catch(() => null),
    send: (tx) => wallet.sendTransaction(tx),
    wouldSucceed: (tx) => publicClient.call({ account: signer.address, to: tx.to, data: tx.data, value: tx.value }).then(() => true, () => false),
    async status(hash) {
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: waitMs });
        return receipt.status === "success" ? "success" : "reverted";
      } catch {
        try {
          await publicClient.getTransaction({ hash });
          return "pending";
        } catch (error) {
          return error instanceof TransactionNotFoundError ? "missing" : "unknown";
        }
      }
    },
  };
}

type StepNames = { done: "attestTx" | "releaseTx"; pending: "attestPending" | "releasePending"; label: string };

/**
 * One step (attest or release) that is safe to retry: a recorded pending hash is looked up first, and
 * a new transaction is sent only if there is none or the earlier one was dropped. A revert is reported,
 * never resent blindly.
 */
async function step(store: SettlementStore, key: { taskId: string; attempt: number }, chain: SettleChain, names: StepNames, build: () => Promise<Tx>): Promise<void> {
  const current = () => store.get(key.taskId, key.attempt)!;
  const settleStatus = async (hash: Hex, status: TxStatus, sentNow: boolean) => {
    if (status === "success") return store.put({ ...current(), [names.done]: hash, [names.pending]: undefined });
    if (status === "reverted") {
      await store.put({ ...current(), [names.pending]: undefined });
      throw new SettlementError(502, `${names.label} reverted on chain (${hash}); it may already be done or the agreement expired`);
    }
    throw new SettlementError(503, `${names.label} ${hash} ${sentNow ? "was sent and " : ""}is not mined yet; try again shortly`);
  };
  const pending = current()[names.pending];
  if (pending) {
    const status = await chain.status(pending);
    if (status !== "missing") return settleStatus(pending, status, false);
    // Dropped from the mempool: clear it and send a fresh one.
    await store.put({ ...current(), [names.pending]: undefined });
  }
  const tx = await build();
  const hash = await chain.send(tx);
  await store.put({ ...current(), [names.pending]: hash });
  return settleStatus(hash, await chain.status(hash), true);
}

export async function settle(
  request: SettleRequest,
  store: SettlementStore,
  signer: PrivateKeyAccount,
  rpcUrl: string,
  chain: SettleChain = rpcSettleChain(signer, rpcUrl),
): Promise<SettlementRecord> {
  const record = store.get(request.taskId, request.attempt);
  if (!record) throw new SettlementError(404, "no condition-true verdict from this arbiter for that task and attempt");
  if (record.releaseTx) return record; // already done

  if (!record.attestTx) {
    try {
      await step(store, request, chain, { done: "attestTx", pending: "attestPending", label: "attest" }, async () => {
        const receipt = await chain.lockReceipt(request.lockTxHash);
        if (!receipt) throw new SettlementError(404, "lock transaction not found on chain");
        const created = createdAgreementFromReceipt(receipt);
        checkAgreementForRecord(created, record, request.agreementId);
        await store.put({ ...store.get(request.taskId, request.attempt)!, agreementId: request.agreementId, agreementContract: created.contract });
        return attestTx(created.id, created.contract);
      });
    } catch (error) {
      // An attest that reverts may mean an earlier attest already went through and its hash was lost (a
      // crash between sending it and recording it). Bull has no view for that, so ask the chain whether a
      // release would succeed now: if it would, the attest is done and the release goes ahead; otherwise
      // (for example the agreement expired) the revert stands.
      const current = store.get(request.taskId, request.attempt)!;
      const attestedEarlier = error instanceof SettlementError && error.status === 502 && current.agreementId !== undefined
        && (await chain.wouldSucceed(releaseTx(BigInt(current.agreementId), current.agreementContract)));
      if (!attestedEarlier) throw error;
    }
  }

  await step(store, request, chain, { done: "releaseTx", pending: "releasePending", label: "release" }, async () => {
    const current = store.get(request.taskId, request.attempt)!;
    return releaseTx(BigInt(current.agreementId!), current.agreementContract);
  });
  return store.get(request.taskId, request.attempt)!;
}

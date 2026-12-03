// Settlement: the only place the arbiter touches the chain.
//
// When the arbiter signs a "condition-true" verdict it records { taskId, attempt, commitment } in a
// small JSON file next to its keys. Later, /attest pays out only for such a record:
//   1. read the lock transaction from the chain and decode its AgreementCreated event,
//   2. check the agreement id matches and its terms hash commits to the SAME terms the arbiter opened
//      (keccak256("enclaus:" + commitment), the commitment the arbiter recomputed itself), and, when
//      the verdict named the submitting wallet, that the agreement pays exactly that wallet,
//   3. send attest(id, 0) from the arbiter's signer, then release(id).
// Each step is recorded, so a retry after a crash never sends a transaction twice.

import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { type Address, type Hex, type PrivateKeyAccount, isAddressEqual, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { attestTx, createdAgreementFromReceipt, expectedTermsHash, releaseTx } from "@enclaus/escrow";

export interface SettlementRecord {
  taskId: string;
  attempt: number;
  commitment: Hex;
  /** The submitting wallet signed into the verdict (arbiter 0.2.0+). Release goes only to this payee. */
  worker?: Address;
  verdictAt: string;
  agreementId?: string;
  attestTx?: Hex;
  releaseTx?: Hex;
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

export async function settle(request: SettleRequest, store: SettlementStore, signer: PrivateKeyAccount, rpcUrl: string): Promise<SettlementRecord> {
  const record = store.get(request.taskId, request.attempt);
  if (!record) throw new SettlementError(404, "no condition-true verdict from this arbiter for that task and attempt");
  if (record.releaseTx) return record; // already done

  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 500 });
  const wallet = createWalletClient({ chain, transport: http(rpcUrl), account: signer });

  if (!record.attestTx) {
    const receipt = await publicClient.getTransactionReceipt({ hash: request.lockTxHash }).catch(() => null);
    if (!receipt) throw new SettlementError(404, "lock transaction not found on chain");
    const created = createdAgreementFromReceipt(receipt);
    checkAgreementForRecord(created, record, request.agreementId);

    const hash = await wallet.sendTransaction(attestTx(created.id, created.contract));
    const attested = await publicClient.waitForTransactionReceipt({ hash });
    if (attested.status !== "success") throw new SettlementError(502, "attest reverted on chain");
    await store.put({ ...record, agreementId: request.agreementId, agreementContract: created.contract, attestTx: hash });
  }

  const current = store.get(request.taskId, request.attempt)!;
  const hash = await wallet.sendTransaction(releaseTx(BigInt(current.agreementId!), current.agreementContract));
  const released = await publicClient.waitForTransactionReceipt({ hash });
  if (released.status !== "success") throw new SettlementError(502, "release reverted on chain (it may already be released or expired)");
  const done = { ...current, releaseTx: hash };
  await store.put(done);
  return done;
}

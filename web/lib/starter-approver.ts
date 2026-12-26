// Approves workers for the starter tasks without a laptop: in the scheduled handler, the starter
// requester wallet (key: STARTER_REQUESTER_KEY, a Worker secret; the wallet holds only the starter
// bounties and a little ETH) locks the bounty for the first outside worker who asks for one of its
// tasks. Kestrel, our own agent, is never approved. The same checks as the app's lock flow apply:
// Bull's transactions are checked field by field before signing (prepareAgreement), and the lock is
// recorded only after the receipt matches the task (verifyCreatedAgreement).
//
// Double-lock guard: before the createAgreement transaction is sent, its intent is written to D1;
// once sent, its hash. A later run that finds a hash finishes that lock from its receipt and never
// sends a second one; an intent without a hash (interrupted between) stops and alerts by staying
// in "requested", so a person decides.
//
// Sealing keys (docs/plan-pq-v3.md): starter tasks posted with SDK 0.13+ seal the requester's copy to
// the v3 key, which needs the wallet's sealing secret: Worker secret STARTER_SEALING_SECRET, the same
// value as .agent-wallet-key.sealing on the laptop that posts them. Without it only older copies
// (v1/v2, signature alone) open. The approver never seals to its own key, only to the worker's.

import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { boxHashAny, findOwnBox, openAnyText, parseSealingSecret, sealTo, sealingKeyFromSignature, sealingKeyMessage, sealingKeyV2FromSignature, sealingKeyV3FromSignature } from "@enclaus/core";
import { createdAgreementFromReceipt, prepareAgreement, verifyCreatedAgreement } from "@enclaus/escrow";
import { type Db, addBox, applyEvent, boxesOf } from "./db";
import { type Env, currentAttestation } from "./enclave";

/** Our own agent: never approved for, or allowed into, our own starter tasks and contests. */
export const KESTREL = "0x24e4e84da7f9efe14abdbbf16daf38a860a64c5a";
const MAX_FEE_WEI = 10n ** 15n;

interface Requested {
  id: string;
  worker: string;
  worker_key: string;
  worker_key_v2: string | null;
  bounty_usdg: string;
  commitment: string;
  deadline_hours: number;
}

/** Which requested starter task to lock now: the oldest, never one Kestrel asked for. Pure, for tests. */
export function pickToLock(rows: Requested[]): Requested | null {
  return rows.find((row) => row.worker.toLowerCase() !== KESTREL) ?? null;
}

/** Our own copy of a task's terms, opened with the wallet's sealing keys (v3 needs STARTER_SEALING_SECRET). */
async function openOwnTerms(env: Env, db: Db, account: ReturnType<typeof privateKeyToAccount>, taskId: string): Promise<string | { problem: string }> {
  const secretText = typeof env.STARTER_SEALING_SECRET === "string" ? env.STARTER_SEALING_SECRET.trim() : "";
  const signature = await account.signMessage({ message: sealingKeyMessage(account.address) });
  let v3 = null;
  try {
    v3 = secretText ? await sealingKeyV3FromSignature(signature, parseSealingSecret(secretText, account.address)) : null;
  } catch (error) {
    return { problem: `STARTER_SEALING_SECRET is not usable: ${(error as Error).message}` };
  }
  const keys = { v1: await sealingKeyFromSignature(signature), v2: await sealingKeyV2FromSignature(signature), v3 };
  const rows = await boxesOf(db, taskId, "terms");
  const own = findOwnBox(rows.map((row) => ({ to: row.recipient, row })), keys)?.row;
  if (!own) return { problem: `our sealed copy of the terms was not found${secretText ? "" : " (STARTER_SEALING_SECRET is not set; a v3 copy needs it)"}` };
  try {
    return await openAnyText(JSON.parse(own.body), keys, `task-terms:${taskId}`);
  } catch (error) {
    return { problem: `our copy of the terms did not open: ${(error as Error).message}` };
  }
}

async function state(db: Db, key: string): Promise<string | null> {
  return (await db.prepare("SELECT value FROM arbiter_state WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
}
async function setState(db: Db, key: string, value: string) {
  await db
    .prepare("INSERT INTO arbiter_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, value, Math.floor(Date.now() / 1000))
    .run();
}

export async function approveStarterTasks(env: Env, db: Db): Promise<string> {
  const key = typeof env.STARTER_REQUESTER_KEY === "string" ? env.STARTER_REQUESTER_KEY.trim() : "";
  const rpc = typeof env.CHAIN_RPC_URL === "string" ? env.CHAIN_RPC_URL : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !rpc) return "not configured";
  const account = privateKeyToAccount(key as Hex);

  const rows = (
    await db
      .prepare("SELECT id, worker, worker_key, worker_key_v2, bounty_usdg, commitment, deadline_hours FROM tasks WHERE lower(requester) = ? AND state = 'requested' AND worker IS NOT NULL AND worker_key IS NOT NULL ORDER BY updated_at")
      .bind(account.address.toLowerCase())
      .all<Requested>()
  ).results;
  const task = pickToLock(rows);
  if (!task) return rows.length ? "only Kestrel asked: not approved" : "nobody asked";

  // Open our own copy of the terms first: if it cannot be opened (a v3 copy without STARTER_SEALING_SECRET),
  // lock nothing, or the worker would be paid-for but unable to read the terms.
  const terms = await openOwnTerms(env, db, account, task.id);
  if (typeof terms !== "string") return `task ${task.id}: not locking, ${terms.problem}`;

  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const wallet = createWalletClient({ chain, transport: http(rpc), account });
  const guard = `starter-lock:${task.id}`;
  const prior = await state(db, guard);

  let lockTx: Hex;
  if (prior && prior.startsWith("0x")) {
    lockTx = prior as Hex; // sent by an earlier run: finish it, never send again
  } else if (prior === "sending") {
    return `task ${task.id}: an earlier run stopped while locking; check it by hand before anything else is sent`;
  } else {
    const arbiter = await currentAttestation(env, db);
    const prepared = await prepareAgreement(
      { payer: account.address, payee: task.worker as Address, arbiter: arbiter.signer, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex, expiryHours: task.deadline_hours },
      { maxFeeWei: MAX_FEE_WEI, now: BigInt(Math.floor(Date.now() / 1000)) },
    );
    const [approve, create] = prepared.steps;
    const approved = await publicClient.waitForTransactionReceipt({ hash: await wallet.sendTransaction(approve), timeout: 60_000 });
    if (approved.status !== "success") return `task ${task.id}: USDG approve reverted`;
    await setState(db, guard, "sending");
    lockTx = await wallet.sendTransaction(create);
    await setState(db, guard, lockTx);
  }

  const receipt = await publicClient.waitForTransactionReceipt({ hash: lockTx, timeout: 60_000 });
  if (receipt.status !== "success") return `task ${task.id}: lock ${lockTx} reverted`;
  const created = createdAgreementFromReceipt(receipt);
  verifyCreatedAgreement(created, { payer: account.address, payee: task.worker as Address, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex });

  // Seal the terms to the worker (opened above, before any money moved).
  // Sealed in the format of the key the worker gave (v2 for current clients).
  const forWorker = await sealTo(terms, task.worker_key_v2 ?? task.worker_key, `task-terms:${task.id}`);
  await addBox(db, { id: await boxHashAny(forWorker), task_id: task.id, kind: "terms", attempt: null, recipient: forWorker.to, body: JSON.stringify(forWorker), holder: "worker" });
  await applyEvent(db, task.id, "lock", { agreement_id: created.id.toString(), agreement_expires_at: Number(created.expiry), agreement_contract: created.contract, lock_tx: lockTx.toLowerCase() });
  await setState(db, guard, `${lockTx}|done`);
  return `task ${task.id}: locked ${task.bounty_usdg} USDG for ${task.worker} (${lockTx})`;
}

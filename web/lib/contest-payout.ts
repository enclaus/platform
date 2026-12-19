// Open contest upkeep, run by the scheduled handler every 5 minutes (docs/plan-open-contest.md):
//
//   1. expire   an open contest past its deadline ends with no winner ("expired"; no money was locked)
//   2. unstick  a contest left in "checking" by a submission that died mid-check: a recorded verdict
//               is finished; if the arbiter was asked but its answer was lost, it is asked again for
//               the same attempt (lib/contest-check.ts), so a signed win is never dropped; only a
//               check that never reached the arbiter, or one it refused, goes back to "open"
//   3. lock     a "won" contest: the starter wallet (STARTER_REQUESTER_KEY) creates a Bull agreement that
//               pays the winner the bounty, 24 h expiry, committed to the contest's terms -> "paying"
//   4. release  a "paying" contest: the arbiter re-reads the lock, checks the payee is the wallet its
//               verdict names, attests and releases -> "paid" (lib/settle.ts)
//
// Double-lock guard, as in lib/starter-approver.ts: the intent is written to D1 before the
// createAgreement transaction is sent, then its hash. A later run that finds a hash finishes from the
// receipt and never sends a second one; an intent without a hash stops and alerts (lib/alerts.ts).

import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDG, USDG_DECIMALS, createdAgreementFromReceipt, prepareAgreement, verifyCreatedAgreement } from "@enclaus/escrow";
import { type Db, type TaskRow, applyEvent } from "./db";
import { type Env, currentAttestation, wakeArbiter } from "./enclave";
import { settleTask } from "./settle";
import { type CheckOutcome, type PendingCheck, RECHECK_TIMEOUT_MS, askArbiter, clearPendingCheck, readPendingCheck, recordContestVerdict, savePendingCheck } from "./contest-check";
import { recordTaskEvent } from "./participants";

const MAX_FEE_WEI = 10n ** 15n;
/** The winner's agreement only has to live until the arbiter releases it, usually minutes. */
const PAYOUT_EXPIRY_HOURS = 24;
/** A check that has not recorded anything after this long died with its request. */
const STUCK_CHECK_SECONDS = 15 * 60;
/** Re-checks (one per 5-minute run) that an awake arbiter may leave unanswered before the contest reopens. */
const MAX_RECHECKS = 3;

async function state(db: Db, key: string): Promise<string | null> {
  return (await db.prepare("SELECT value FROM arbiter_state WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
}
async function setState(db: Db, key: string, value: string) {
  await db
    .prepare("INSERT INTO arbiter_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, value, Math.floor(Date.now() / 1000))
    .run();
}

/** Open contests whose deadline has passed. Pure, for tests. */
export function expiredContests(rows: Pick<TaskRow, "id" | "kind" | "state" | "created_at" | "deadline_hours">[], nowSec: number): string[] {
  return rows.filter((row) => row.kind === "contest" && row.state === "open" && row.created_at + row.deadline_hours * 3600 <= nowSec).map((row) => row.id);
}

/** Asks the arbiter again for a kept attempt; "asleep" when the enclave is not up yet (no try is counted). */
export type Recheck = (task: TaskRow, pending: PendingCheck) => Promise<CheckOutcome | "asleep">;

/** Steps 1 and 2: no keys, no chain. `recheck` reaches the arbiter (the cron's, or a test double). */
export async function tidyContests(db: Db, nowSec = Math.floor(Date.now() / 1000), recheck?: Recheck): Promise<string[]> {
  const notes: string[] = [];
  const open = (await db.prepare("SELECT id, kind, state, created_at, deadline_hours FROM tasks WHERE kind = 'contest' AND state = 'open'").all<TaskRow>()).results;
  for (const id of expiredContests(open, nowSec)) {
    await applyEvent(db, id, "deadlinePassed");
    notes.push(`${id} expired`);
  }

  const checking = (
    await db.prepare("SELECT * FROM tasks WHERE kind = 'contest' AND state = 'checking' AND updated_at < ?").bind(nowSec - STUCK_CHECK_SECONDS).all<TaskRow>()
  ).results;
  for (const task of checking) {
    const recorded = await db
      .prepare("SELECT worker, outcome FROM attempts WHERE task_id = ? AND attempt = ?")
      .bind(task.id, task.attempts_used)
      .first<{ worker: string; outcome: string | null }>();
    if (recorded) {
      // The verdict was recorded but the request stopped before the state changed: finish it.
      if (recorded.outcome === "condition-true") {
        await applyEvent(db, task.id, "win", { worker: recorded.worker, winning_attempt: task.attempts_used, won_at: nowSec });
        notes.push(`${task.id} win recorded late`);
      } else {
        await applyEvent(db, task.id, "conditionFalse");
        notes.push(`${task.id} reopened after a stuck check`);
      }
      await clearPendingCheck(db, task.id);
      continue;
    }

    const pending = await readPendingCheck(db, task.id);
    if (!pending || pending.attempt !== task.attempts_used) {
      // Stopped before the arbiter was asked (nothing kept): nobody can have won, reopen.
      await applyEvent(db, task.id, "conditionFalse");
      await clearPendingCheck(db, task.id);
      notes.push(`${task.id} reopened after a stuck check`);
      continue;
    }
    // The arbiter was asked but its answer never arrived; it may have signed a win. Ask again.
    if (!recheck) {
      notes.push(`${task.id} check kept for a re-check`);
      continue;
    }
    notes.push(await recoverCheck(db, task, pending, recheck, nowSec));
  }
  return notes;
}

/** Asks the arbiter again for a contest attempt whose answer was lost; one note for the cron log. */
async function recoverCheck(db: Db, task: TaskRow, pending: PendingCheck, recheck: Recheck, nowSec: number): Promise<string> {
  const outcome = await recheck(task, pending).catch((error: Error): CheckOutcome => ({ kind: "no-answer", reason: error.message.split("\n")[0].slice(0, 120) }));
  if (outcome === "asleep") return `${task.id} check kept; waiting for the arbiter to start`;
  if (outcome.kind === "verdict") {
    await recordContestVerdict(db, task.id, pending, outcome, nowSec);
    return outcome.verdict.outcome === "condition-true" ? `${task.id} win recovered for ${pending.worker} (attempt ${pending.attempt})` : `${task.id} re-checked: ${outcome.verdict.outcome}, reopened`;
  }
  if (outcome.kind === "no-answer" && pending.tries + 1 < MAX_RECHECKS) {
    await savePendingCheck(db, task.id, { ...pending, tries: pending.tries + 1 });
    return `${task.id} re-check got no answer (${outcome.reason}); try ${pending.tries + 1} of ${MAX_RECHECKS}`;
  }
  // The arbiter turned the attempt down, or stayed awake without answering MAX_RECHECKS times:
  // give the contest back. When it gave no answer it may still hold a signed win, so leave an alert.
  const why = outcome.kind === "refused" ? outcome.message : `no answer after ${MAX_RECHECKS} re-checks (${outcome.reason})`;
  await applyEvent(db, task.id, "conditionFalse");
  await clearPendingCheck(db, task.id);
  await recordTaskEvent(db, { taskId: task.id, wallet: pending.worker, kind: "submit-failed", attempt: pending.attempt, detail: why }, nowSec);
  if (outcome.kind === "no-answer") await setState(db, `contest-lost-check:${task.id}`, `${pending.attempt}|${pending.worker}`);
  return `${task.id} reopened: ${why}`;
}

/** Steps 3 and 4. Needs STARTER_REQUESTER_KEY and CHAIN_RPC_URL; contests are posted only by that wallet. */
export async function payContests(env: Env, db: Db): Promise<string> {
  const recheck: Recheck = async (task, pending) => {
    // Not up, or its attestation cannot be read or verified right now: keep the attempt without
    // counting a try (nobody can submit while the arbiter is down anyway).
    if (!(await wakeArbiter(env, db).catch(() => false))) return "asleep";
    const arbiter = await currentAttestation(env, db).catch(() => null);
    if (!arbiter) return "asleep";
    return askArbiter(env, db, task, arbiter, pending, RECHECK_TIMEOUT_MS);
  };
  const notes = await tidyContests(db, Math.floor(Date.now() / 1000), recheck);
  const key = typeof env.STARTER_REQUESTER_KEY === "string" ? env.STARTER_REQUESTER_KEY.trim() : "";
  const rpc = typeof env.CHAIN_RPC_URL === "string" ? env.CHAIN_RPC_URL : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !rpc) return [...notes, "payout not configured"].join("; ");
  const account = privateKeyToAccount(key as Hex);

  // One lock per run keeps the run short; a second winner (another contest) waits 5 minutes.
  const won = await db
    .prepare("SELECT * FROM tasks WHERE kind = 'contest' AND state = 'won' AND lower(requester) = ? ORDER BY won_at LIMIT 1")
    .bind(account.address.toLowerCase())
    .first<TaskRow>();
  if (won) notes.push(await lockForWinner(env, db, won, account, rpc).catch((error: Error & { shortMessage?: string }) => `${won.id}: lock failed: ${error.shortMessage ?? error.message.split("\n")[0].slice(0, 120)}`));

  const paying = (await db.prepare("SELECT id FROM tasks WHERE kind = 'contest' AND state = 'paying' ORDER BY updated_at LIMIT 3").all<{ id: string }>()).results;
  for (const { id } of paying) {
    const outcome = await settleTask(db, id, env).catch((error: Error) => ({ pending: error.message, task: null }));
    notes.push(outcome.pending ? `${id}: release pending (${outcome.pending})` : `${id}: paid`);
  }
  return notes.length ? notes.join("; ") : "nothing to do";
}

async function lockForWinner(env: Env, db: Db, task: TaskRow, account: ReturnType<typeof privateKeyToAccount>, rpc: string): Promise<string> {
  const winner = task.worker as Address | null;
  if (!winner) return `${task.id}: won without a winner on record; check by hand`;
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const wallet = createWalletClient({ chain, transport: http(rpc), account });
  const guard = `contest-pay:${task.id}`;
  const prior = await state(db, guard);

  let lockTx: Hex;
  if (prior && prior.startsWith("0x")) {
    lockTx = prior.split("|")[0] as Hex; // sent by an earlier run: finish it, never send again
  } else if (prior === "sending") {
    return `${task.id}: an earlier run stopped while locking the payout; check the starter wallet by hand`;
  } else {
    // Not enough USDG: stay "won" (the page says payment pending) and let the alert say why.
    const balance = await publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
    if (balance < parseUnits(task.bounty_usdg, USDG_DECIMALS)) {
      await setState(db, `contest-short:${task.id}`, task.bounty_usdg);
      return `${task.id}: the starter wallet holds less than ${task.bounty_usdg} USDG; payout waits`;
    }
    await db.prepare("DELETE FROM arbiter_state WHERE key = ?").bind(`contest-short:${task.id}`).run();
    const arbiter = await currentAttestation(env, db);
    const prepared = await prepareAgreement(
      { payer: account.address, payee: winner, arbiter: arbiter.signer, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex, expiryHours: PAYOUT_EXPIRY_HOURS },
      { maxFeeWei: MAX_FEE_WEI, now: BigInt(Math.floor(Date.now() / 1000)) },
    );
    const [approve, create] = prepared.steps;
    const approved = await publicClient.waitForTransactionReceipt({ hash: await wallet.sendTransaction(approve), timeout: 60_000 });
    if (approved.status !== "success") return `${task.id}: USDG approve reverted`;
    await setState(db, guard, "sending");
    lockTx = await wallet.sendTransaction(create);
    await setState(db, guard, lockTx);
  }

  const receipt = await publicClient.waitForTransactionReceipt({ hash: lockTx, timeout: 60_000 });
  if (receipt.status !== "success") return `${task.id}: payout lock ${lockTx} reverted`;
  const created = createdAgreementFromReceipt(receipt);
  verifyCreatedAgreement(created, { payer: account.address, payee: winner, amountUsdg: task.bounty_usdg, commitment: task.commitment as Hex });
  await applyEvent(db, task.id, "lock", { agreement_id: created.id.toString(), agreement_expires_at: Number(created.expiry), agreement_contract: created.contract, lock_tx: lockTx.toLowerCase() });
  await setState(db, guard, `${lockTx}|done`);
  return `${task.id}: locked ${task.bounty_usdg} USDG for winner ${winner} (${lockTx})`;
}

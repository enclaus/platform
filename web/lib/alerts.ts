// Alerts to the operator's Telegram, run by the scheduled handler (web/worker.ts) every 5 minutes.
// Each alert repeats at most every 6 hours while its condition holds; a short "resolved" note is
// sent when it clears. Settings: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (without them, nothing is
// sent), CHAIN_RPC_URL, PHALA_API_KEY, PHALA_CVM_ID. Messages never contain task content.
//
// Checks:
//   every run  enclave failed to boot, or stuck starting for 10+ minutes
//              a task in "checking" (exploit worked, payment not sent) for 30+ minutes
//   hourly     arbiter signer or scan relayer below 0.0003 ETH; Phala balance below $2

import type { Db } from "./db";
import type { Env } from "./enclave";

const PHALA_API = "https://cloud-api.phala.com/api/v1";
const REPEAT_SECONDS = 6 * 3600;
const LOW_ETH_WEI = 300_000_000_000_000n; // 0.0003 ETH, about 25 attest+release pairs
const LOW_PHALA_USD = 2;
/** Wallets that pay gas for Enclaus: the enclave arbiter's signer and the scan API's relayer. */
export const GAS_WALLETS: Record<string, `0x${string}`> = {
  "arbiter signer": "0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254",
  "scan relayer": "0xBAcc7291214de70ca00d2Fc0ac14374AFCF631D1",
  "reputation writer": "0x605F7c796158a284Bb145D0d9E242Cd9fAcC8143",
  "starter requester": "0x31980E39d8Eb56F2C6407d926D320e221d431880",
};

export interface Finding {
  key: string;
  message: string;
}

const text = (env: Env, name: string) => (typeof env[name] === "string" ? (env[name] as string).trim() : "");

async function rpc<T>(env: Env, method: string, params: unknown[]): Promise<T | null> {
  const url = text(env, "CHAIN_RPC_URL");
  if (!url) return null;
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const body = (await response?.json().catch(() => null)) as { result?: T } | null;
  return body?.result ?? null;
}

async function phala(env: Env, path: string): Promise<Record<string, unknown> | null> {
  const key = text(env, "PHALA_API_KEY");
  if (!key) return null;
  const response = await fetch(`${PHALA_API}${path}`, { headers: { "X-API-Key": key, "X-Phala-Version": "2026-11-11" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  return response?.ok ? ((await response.json().catch(() => null)) as Record<string, unknown> | null) : null;
}

/** Everything wrong right now. `hourly` adds the balance checks (once an hour is plenty). */
export async function findProblems(env: Env, db: Db, options: { hourly: boolean; nowSec?: number }): Promise<Finding[]> {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const found: Finding[] = [];

  const cvm = text(env, "PHALA_CVM_ID");
  if (cvm) {
    const state = await phala(env, `/cvms/${encodeURIComponent(cvm)}/state`);
    if (state && String(state.boot_error ?? "")) found.push({ key: "enclave-boot", message: `The arbiter enclave failed to boot: ${String(state.boot_error).slice(0, 200)}` });
    const lastStart = await db.prepare("SELECT updated_at FROM arbiter_state WHERE key = 'last_start'").first<{ updated_at: number }>();
    if (state?.status === "starting" && lastStart && nowSec - lastStart.updated_at > 600) {
      found.push({ key: "enclave-slow", message: "The arbiter enclave has been starting for over 10 minutes." });
    }
    if (!state) found.push({ key: "phala-api", message: "Phala's API did not answer (state of the arbiter enclave unknown)." });
  }

  const interrupted = await db.prepare("SELECT key FROM arbiter_state WHERE key LIKE 'starter-lock:%' AND value = 'sending'").all<{ key: string }>();
  if (interrupted.results.length) {
    found.push({ key: "starter-lock", message: `A starter-task lock was interrupted while sending (${interrupted.results.map((row) => row.key.slice(13)).join(", ")}). Check the requester wallet's last transactions before anything else is sent.` });
  }

  // Open contests (lib/contest-payout.ts): an interrupted payout lock, a short starter wallet, a winner unpaid for 30 minutes.
  const contestSending = await db.prepare("SELECT key FROM arbiter_state WHERE key LIKE 'contest-pay:%' AND value = 'sending'").all<{ key: string }>();
  if (contestSending.results.length) {
    found.push({ key: "contest-lock", message: `A contest payout lock was interrupted while sending (${contestSending.results.map((row) => row.key.slice(12)).join(", ")}). Check the starter wallet's last transactions before anything else is sent.` });
  }
  const short = await db.prepare("SELECT key, value FROM arbiter_state WHERE key LIKE 'contest-short:%'").all<{ key: string; value: string }>();
  for (const row of short.results) {
    found.push({ key: `contest-short-${row.key.slice(14)}`, message: `Contest ${row.key.slice(14)} has a winner, but the starter wallet holds less than ${row.value} USDG. Top it up; the payout runs on its own after that.` });
  }
  // A check whose answer was lost and that the arbiter never answered again (lib/contest-check.ts):
  // the contest reopened, but the arbiter may hold a signed win for that attempt.
  const lost = await db.prepare("SELECT key, value FROM arbiter_state WHERE key LIKE 'contest-lost-check:%'").all<{ key: string; value: string }>();
  for (const row of lost.results) {
    const [attempt, wallet] = row.value.split("|");
    found.push({ key: `contest-lost-check-${row.key.slice(19)}`, message: `Contest ${row.key.slice(19)} reopened after attempt ${attempt} (wallet ${wallet}) got no answer from the arbiter on re-check. The arbiter may hold a signed win for it: check by hand, then delete arbiter_state key ${row.key}.` });
  }
  const unpaid = await db
    .prepare("SELECT id FROM tasks WHERE kind = 'contest' AND state IN ('won', 'paying') AND won_at < ? ORDER BY won_at LIMIT 5")
    .bind(nowSec - 1800)
    .all<{ id: string }>();
  if (unpaid.results.length) {
    found.push({ key: "contest-unpaid", message: `A contest winner has waited 30+ minutes for payment (${unpaid.results.map((row) => row.id).join(", ")}).` });
  }

  const stuck = await db
    .prepare("SELECT id FROM tasks WHERE state = 'checking' AND kind = 'exclusive' AND updated_at < ? ORDER BY updated_at LIMIT 5")
    .bind(nowSec - 1800)
    .all<{ id: string }>();
  if (stuck.results.length) {
    found.push({ key: "payment-stuck", message: `Payment not sent for 30+ minutes on task ${stuck.results.map((row) => row.id).join(", ")} (exploit confirmed, release pending).` });
  }

  if (options.hourly) {
    for (const [name, address] of Object.entries(GAS_WALLETS)) {
      const hex = await rpc<string>(env, "eth_getBalance", [address, "latest"]);
      if (hex !== null && BigInt(hex) < LOW_ETH_WEI) {
        found.push({ key: `gas-${name}`, message: `Low gas: the ${name} ${address} has ${(Number(BigInt(hex)) / 1e18).toFixed(6)} ETH. Top it up on Robinhood Chain.` });
      }
    }
    const me = await phala(env, "/auth/me");
    const balance = Number((me?.credits as { balance?: string } | undefined)?.balance ?? Number.NaN);
    if (Number.isFinite(balance) && balance < LOW_PHALA_USD) {
      found.push({ key: "phala-balance", message: `Phala balance is $${balance.toFixed(2)}. Top up at cloud.phala.com, or the arbiter enclave cannot start.` });
    }
  }
  return found;
}

export async function sendTelegram(env: Env, message: string): Promise<boolean> {
  const token = text(env, "TELEGRAM_BOT_TOKEN");
  const chat = text(env, "TELEGRAM_CHAT_ID");
  if (!token || !chat) return false;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: `Enclaus: ${message}`, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return Boolean(response?.ok);
}

/** Runs the checks, sends what is new or due again, and notes what cleared. Returns a summary line. */
export async function runAlerts(env: Env, db: Db, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const hourly = new Date(nowSec * 1000).getUTCMinutes() < 5;
  const found = await findProblems(env, db, { hourly, nowSec });
  const open = (await db.prepare("SELECT key, updated_at FROM arbiter_state WHERE key LIKE 'alert:%'").all<{ key: string; updated_at: number }>()).results;
  let sent = 0;
  for (const finding of found) {
    const previous = open.find((row) => row.key === `alert:${finding.key}`);
    if (previous && nowSec - previous.updated_at < REPEAT_SECONDS) continue;
    if (await sendTelegram(env, finding.message)) sent++;
    await db
      .prepare("INSERT INTO arbiter_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(`alert:${finding.key}`, finding.message, nowSec)
      .run();
  }
  // Balance findings only exist on hourly runs, so they clear only then.
  for (const row of open) {
    const key = row.key.slice("alert:".length);
    const balanceKey = key.startsWith("gas-") || key === "phala-balance";
    if (found.some((finding) => finding.key === key) || (balanceKey && !hourly)) continue;
    await sendTelegram(env, `resolved: ${key}`);
    await db.prepare("DELETE FROM arbiter_state WHERE key = ?").bind(row.key).run();
  }
  return `${found.length} problem(s), ${sent} alert(s) sent`;
}

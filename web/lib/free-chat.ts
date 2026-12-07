// Free private chat: a signed-in wallet gets a few Locksley messages a day on the app's own OffRouter key.
// The browser still encrypts to the attested enclave; the Worker only adds the Authorization header and passes
// the ciphertext on, so it never sees a message or an answer. The key never reaches a browser.
//
// What the Worker can still check, because OffRouter's gateway sees it too: the model, max_tokens and the size.
// Limits are counted in D1 (rate_events), the same table the task limits use.

import type { Db } from "./db";

export const FREE_MODEL_IDS = ["locksley-27b"] as const;
export const FREE_MAX_TOKENS = 4096;
/** The encrypted body of a full 32k-token conversation is far below this. */
export const FREE_MAX_BODY_BYTES = 400_000;
export const FREE_PER_WALLET_PER_DAY = 5;
export const FREE_PER_IP_PER_DAY = 10;
/** Locksley at $0.36 / $1.80 per million tokens: a full context plus 4,096 answer tokens is about $0.02. */
export const FREE_WORST_CASE_CALL_USD = 0.02;
export const FREE_DEFAULT_DAILY_USD = 3;

export const FREE_KIND_WALLET = "chat-free";
export const FREE_KIND_IP = "chat-free-ip";
export const FREE_KIND_GLOBAL = "chat-free-all";
const DAY_SECONDS = 86_400;

export class FreeChatError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The daily budget in USD from the secret; anything that is not a positive number falls back to the default. */
export function dailyBudgetUsd(raw: string): number {
  const value = Number(raw);
  return raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : FREE_DEFAULT_DAILY_USD;
}

/** Calls per rolling day the budget pays for, counted at the worst-case price per call. */
export const globalCallCap = (budgetUsd: number) => Math.max(1, Math.floor(budgetUsd / FREE_WORST_CASE_CALL_USD));

/**
 * What the request body may say. `max_tokens` and `model` travel in the clear (the gateway sees them), so they can be
 * held to the free tier's terms without opening any message. Returns the reason, or null when the body is fine.
 */
export function refuseBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return "send the encrypted request as JSON";
  const { model, max_tokens: maxTokens } = body as { model?: unknown; max_tokens?: unknown };
  if (typeof model !== "string" || !(FREE_MODEL_IDS as readonly string[]).includes(model)) return "free chat is for Locksley only; use your own key for other models";
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > FREE_MAX_TOKENS) return `free chat allows at most ${FREE_MAX_TOKENS} answer tokens`;
  if ("tools" in body || "logprobs" in body) return "free chat takes plain messages only";
  return null;
}

/** Only these request headers go to OffRouter: the E2EE set and the content type. The browser's cookie never does. */
export function forwardableRequestHeaders(source: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of source.entries()) {
    if (name.startsWith("x-e2ee-") || name === "x-model-pub-key" || name === "content-type" || name === "accept") out[name] = value;
  }
  return out;
}

/** Response headers handed back: the E2EE markers the browser checks, the content type, and never a cache. */
export function forwardableResponseHeaders(source: Headers): Headers {
  const out = new Headers({ "cache-control": "no-store" });
  for (const [name, value] of source.entries()) {
    if (name.startsWith("x-e2ee-") || name === "content-type") out.set(name, value);
  }
  return out;
}

// ---------- Counting ----------

const count = async (db: Db, who: string, kind: string, sinceSec: number): Promise<number> =>
  Number((await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE wallet = ? AND kind = ? AND at >= ?").bind(who, kind, sinceSec).first<{ n: number }>())?.n ?? 0);

export interface FreeUsage {
  used: number;
  limit: number;
  left: number;
  /** True when today's shared budget is gone, whatever this wallet has left. */
  budgetExhausted: boolean;
}

export async function freeUsage(db: Db, wallet: string, budgetUsd: number, nowSec = Math.floor(Date.now() / 1000)): Promise<FreeUsage> {
  const since = nowSec - DAY_SECONDS;
  const used = await count(db, wallet.toLowerCase(), FREE_KIND_WALLET, since);
  const budgetExhausted = (await count(db, "global", FREE_KIND_GLOBAL, since)) >= globalCallCap(budgetUsd);
  return { used, limit: FREE_PER_WALLET_PER_DAY, left: Math.max(0, FREE_PER_WALLET_PER_DAY - used), budgetExhausted };
}

/** Checks the wallet, IP and shared budget, then records one use of each. Throws FreeChatError (429) with the reason. */
export async function takeFreeCall(db: Db, wallet: string, ip: string, budgetUsd: number, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
  const since = nowSec - DAY_SECONDS;
  const who = wallet.toLowerCase();
  const ipKey = `ip:${ip || "unknown"}`;
  if ((await count(db, who, FREE_KIND_WALLET, since)) >= FREE_PER_WALLET_PER_DAY) {
    throw new FreeChatError(429, `you used your ${FREE_PER_WALLET_PER_DAY} free messages for the last 24 hours; use your own OffRouter key to keep going`);
  }
  if ((await count(db, ipKey, FREE_KIND_IP, since)) >= FREE_PER_IP_PER_DAY) {
    throw new FreeChatError(429, "this network used up today's free messages; use your own OffRouter key");
  }
  if ((await count(db, "global", FREE_KIND_GLOBAL, since)) >= globalCallCap(budgetUsd)) {
    throw new FreeChatError(429, "today's free messages for everyone are used up; try again later or use your own OffRouter key");
  }
  const insert = (who2: string, kind: string) => db.prepare("INSERT INTO rate_events (wallet, kind, at) VALUES (?, ?, ?)").bind(who2, kind, nowSec).run();
  await insert(who, FREE_KIND_WALLET);
  await insert(ipKey, FREE_KIND_IP);
  await insert("global", FREE_KIND_GLOBAL);
  // Old rows are not needed after two days.
  await db.prepare("DELETE FROM rate_events WHERE kind IN (?, ?, ?) AND at < ?").bind(FREE_KIND_WALLET, FREE_KIND_IP, FREE_KIND_GLOBAL, nowSec - 2 * DAY_SECONDS).run();
}

/** Gives the call back when OffRouter did not answer it (an error before any text), so a failure costs nothing. */
export async function releaseFreeCall(db: Db, wallet: string, ip: string, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
  const drop = (who: string, kind: string) =>
    db.prepare("DELETE FROM rate_events WHERE rowid = (SELECT rowid FROM rate_events WHERE wallet = ? AND kind = ? AND at <= ? ORDER BY at DESC LIMIT 1)").bind(who, kind, nowSec).run();
  await drop(wallet.toLowerCase(), FREE_KIND_WALLET);
  await drop(`ip:${ip || "unknown"}`, FREE_KIND_IP);
  await drop("global", FREE_KIND_GLOBAL);
}

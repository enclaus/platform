// Server-only configuration. In the Workers runtime values come from the Cloudflare bindings
// (secrets set with `wrangler secret put`); in `next dev` / preview, from web/.dev.vars.
import { getCloudflareContext } from "@opennextjs/cloudflare";

export function serverEnv(name: "SESSION_SECRET" | "ARBITER_URL" | "CHAIN_RPC_URL"): string {
  let value: unknown;
  try {
    value = (getCloudflareContext().env as Record<string, unknown>)[name];
  } catch {
    // outside a request (build time): fall through to process.env
  }
  value ??= process.env[name];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is not configured`);
  return value;
}

/** Optional settings: ARBITER_TOKEN (sent to the arbiter), ALLOWED_WALLETS (limits access when set; empty = open to every wallet), TOKEN_ADDRESS and
 *  TOKEN_ACCESS_MIN (token holders may join the pilot), TOKEN_BUY_URL (where to get the token, https only; no link is shown while unset), TOKEN_FIRST_LOOK_MIN and FIRST_LOOK_MINUTES (holders see
 *  new open tasks first), INTERNAL_WALLETS (our own test wallets, left out of public stats), ONECLICK_JWT (NEAR Intents 1Click API key for top-ups, optional), TOPUP_ENABLED ("1" shows the top-up from Base or Arbitrum). Empty when unset. */
export function optionalEnv(name: "OFFROUTER_FREE_KEY" | "FREE_CHAT_DAILY_USD" | "ARBITER_TOKEN" | "ALLOWED_WALLETS" | "INTERNAL_WALLETS" | "TOKEN_ADDRESS" | "TOKEN_BUY_URL" | "TOKEN_ACCESS_MIN" | "TOKEN_FIRST_LOOK_MIN" | "FIRST_LOOK_MINUTES" | "ONECLICK_JWT" | "TOPUP_ENABLED"): string {
  let value: unknown;
  try {
    value = (getCloudflareContext().env as Record<string, unknown>)[name];
  } catch {
    // outside a request
  }
  value ??= process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

/** The D1 database (binding "DB" in wrangler.jsonc). Only available inside a request. */
export function database(): import("./db").Db {
  const db = (getCloudflareContext().env as Record<string, unknown>).DB;
  if (!db) throw new Error("D1 binding DB is not configured");
  return db as import("./db").Db;
}

/** All settings as one object (Cloudflare bindings first, then process.env), for code that also runs in the scheduled handler. */
export function appEnv(): Record<string, unknown> {
  let bindings: Record<string, unknown> = {};
  try {
    bindings = getCloudflareContext().env as Record<string, unknown>;
  } catch {
    // outside a request
  }
  return { ...process.env, ...bindings };
}

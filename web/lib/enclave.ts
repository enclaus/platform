// The arbiter in its Intel TDX enclave (Phala Cloud), seen from the app.
//
// The enclave runs only when there is work: a check or a payment wakes it (Phala's start API), and
// the scheduled handler stops it after ARBITER_IDLE_MINUTES without use. While it is stopped, tasks
// can still be sealed: the app keeps the last attestation it verified, and the keys in it are
// derived from the enclave's key service, so they are the same after every start.
//
// Every attestation is verified before its keys are used (Intel's DCAP signature, keys bound in the
// report data, event log replayed to RTMR3, compose hash one we published), never just trusted.
//
// Settings (Worker secrets / vars): ARBITER_URL, ARBITER_TOKEN, PHALA_API_KEY, PHALA_CVM_ID,
// ARBITER_COMPOSE_HASHES (comma-separated published builds), ARBITER_IDLE_MINUTES (default 15).
// Without PHALA_CVM_ID the arbiter is treated as always on (local development, the old VPS arbiter).

import { getCollateralAndVerify } from "@phala/dcap-qvl";
import { type ArbiterAttestationDoc, AttestationError, type QuoteCheck, verifyArbiterAttestation } from "@enclaus/core";
import type { Db } from "./db";
import { checkEnclaveStart } from "./limits";

export type Env = Record<string, unknown>;

const PHALA_API = "https://cloud-api.phala.com/api/v1";
const PHALA_API_VERSION = "2026-11-11";

export interface Attestation extends ArbiterAttestationDoc {
  signer: `0x${string}`;
  version?: string;
  reportData: string;
  appId?: string | null;
  note?: string;
  /** Set by the app: when it last verified this attestation itself, and the Intel TCB status. */
  verifiedAt?: number;
  tcbStatus?: string;
}

export class ArbiterUnavailable extends Error {}

const text = (env: Env, name: string) => (typeof env[name] === "string" ? (env[name] as string).trim() : "");

/** A call to the arbiter with the access token, a timeout, and null when it cannot be reached. */
export async function arbiterRequest(env: Env, path: string, init: RequestInit = {}, timeoutMs = 120_000): Promise<Response | null> {
  const headers = new Headers(init.headers);
  const token = text(env, "ARBITER_TOKEN");
  if (token) headers.set("authorization", `Bearer ${token}`);
  return fetch(`${text(env, "ARBITER_URL")}${path}`, { ...init, headers, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
}

async function phala(env: Env, path: string, method: "GET" | "POST" = "GET"): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${PHALA_API}${path}`, {
    method,
    headers: { "X-API-Key": text(env, "PHALA_API_KEY"), "X-Phala-Version": PHALA_API_VERSION, accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return null;
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) console.error(`phala ${method} ${path}: ${response.status}`);
  return response.ok ? body : null;
}

async function readState(db: Db, key: string): Promise<{ value: string; updated_at: number } | null> {
  return db.prepare("SELECT value, updated_at FROM arbiter_state WHERE key = ?").bind(key).first();
}

async function writeState(db: Db, key: string, value: string) {
  await db
    .prepare("INSERT INTO arbiter_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, value, Math.floor(Date.now() / 1000))
    .run();
}

const onDemand = (env: Env) => Boolean(text(env, "PHALA_CVM_ID") && text(env, "PHALA_API_KEY"));

/**
 * Makes sure the arbiter can take work now. True when it answers; otherwise the enclave is asked to
 * start (if it was stopped) and false comes back, so the caller can say "try again in a few minutes".
 */
export async function wakeArbiter(env: Env, db: Db): Promise<boolean> {
  const health = await arbiterRequest(env, "/health", {}, 6_000);
  if (health?.ok) {
    await writeState(db, "last_activity", String(Date.now()));
    return true;
  }
  if (!onDemand(env)) return false;
  const state = await phala(env, `/cvms/${encodeURIComponent(text(env, "PHALA_CVM_ID"))}/state`);
  const status = String(state?.status ?? "");
  if (["stopped", "exited", "shutdown", "shut_down"].includes(status)) {
    // Throws LimitError when today's start budget is used up (shown to the caller as 429).
    await checkEnclaveStart(db, Number(text(env, "ENCLAVE_STARTS_PER_DAY") || 30));
    await phala(env, `/cvms/${encodeURIComponent(text(env, "PHALA_CVM_ID"))}/start`, "POST");
    await writeState(db, "last_start", String(Date.now()));
  }
  // Count the wake-up as activity, so the idle check does not stop it before the work arrives.
  await writeState(db, "last_activity", String(Date.now()));
  return false;
}

export const STARTING_MESSAGE = "the arbiter's enclave was stopped and is starting now (about a minute); nothing was used, try again shortly";

/** Scheduled: stops the enclave after ARBITER_IDLE_MINUTES without work. Never stops it mid-check. */
export async function stopIdleArbiter(env: Env, db: Db): Promise<string> {
  if (!onDemand(env)) return "always-on arbiter: nothing to do";
  const idleMinutes = Number(text(env, "ARBITER_IDLE_MINUTES") || 15);
  const last = Number((await readState(db, "last_activity"))?.value ?? 0);
  if (Date.now() - last < idleMinutes * 60_000) return "recently used";
  const id = encodeURIComponent(text(env, "PHALA_CVM_ID"));
  const state = await phala(env, `/cvms/${id}/state`);
  if (state?.status !== "running") return `status ${String(state?.status ?? "unknown")}`;
  const health = await arbiterRequest(env, "/health", {}, 6_000);
  const busy = health?.ok ? Number(((await health.json().catch(() => ({}))) as { waiting?: number }).waiting ?? 0) : 0;
  if (busy > 0) {
    await writeState(db, "last_activity", String(Date.now()));
    return "busy";
  }
  await phala(env, `/cvms/${id}/shutdown`, "POST");
  return "stopped";
}

/** Intel DCAP verification of a TDX quote (collateral from Phala's PCCS, Intel's root of trust). */
async function verifyQuote(quote: Uint8Array): Promise<QuoteCheck> {
  const verified = await getCollateralAndVerify(quote);
  const td = verified.report.asTd10() ?? verified.report.asTd15()?.base ?? verified.report.asTd15Ex()?.base.base;
  if (!td) throw new AttestationError("the quote is not a TDX quote");
  return { status: String(verified.status), reportData: td.reportData, rtMr3: td.rtMr3 };
}

/** How long a verified attestation may be reused while the arbiter is stopped or unreachable. */
export const ATTESTATION_REUSE_SECONDS = 7 * 24 * 3600;

const plainHash = (hash: string | null | undefined) => (hash ?? "").trim().toLowerCase().replace(/^0x/, "");

/** A SIMULATED arbiter has no quote; it is accepted only from a loopback ARBITER_URL (local development). */
export function simulatedArbiterAllowed(env: Env): boolean {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(text(env, "ARBITER_URL")).hostname);
  } catch {
    return false;
  }
}

/** A stored attestation may stand in for a live one only if it was TDX-verified by this app, recently,
 *  for a build that is still published (a build removed from ARBITER_COMPOSE_HASHES stops at once). */
export function reusableAttestation(last: Attestation | null, published: string[], nowSeconds: number): Attestation | null {
  if (!last || last.mode !== "TDX" || !last.verifiedAt) return null;
  if (nowSeconds - last.verifiedAt > ATTESTATION_REUSE_SECONDS) return null;
  if (!published.map(plainHash).includes(plainHash(last.composeHash))) return null;
  return last;
}

/**
 * The ML-DSA verdict key from the last attestation this app verified against the TDX quote, or null
 * (arbiter before 0.6.0, or never verified). The key belongs to the enclave app, like the other keys,
 * so it stays the same across builds; the proof page checks stored PQ signatures against it.
 */
export async function verifiedVerdictKeyPq(db: Db): Promise<string | null> {
  const cached = await readState(db, "attestation");
  if (!cached) return null;
  const last = JSON.parse(cached.value) as Attestation;
  return last.mode === "TDX" && last.verifiedAt && last.verdictPublicKeyPq ? last.verdictPublicKeyPq : null;
}

/**
 * The arbiter's keys to seal to, verified; fails closed. Live from the arbiter when it is up
 * (re-verified when the quote changes), otherwise the last verified copy if reusableAttestation()
 * accepts it. A SIMULATED arbiter is refused unless ARBITER_URL is a loopback address.
 */
export async function currentAttestation(env: Env, db: Db): Promise<Attestation> {
  const published = text(env, "ARBITER_COMPOSE_HASHES").split(",");
  const cached = await readState(db, "attestation");
  const last = reusableAttestation(cached ? (JSON.parse(cached.value) as Attestation) : null, published, Math.floor(Date.now() / 1000));
  const response = await arbiterRequest(env, "/attestation", {}, 6_000);
  if (!response?.ok) {
    if (last) return last;
    if (onDemand(env) && !(await wakeArbiter(env, db))) throw new ArbiterUnavailable(STARTING_MESSAGE);
    throw new ArbiterUnavailable("the arbiter is not reachable right now");
  }
  const live = (await response.json()) as Attestation;
  if (live.mode !== "TDX") {
    if (simulatedArbiterAllowed(env)) return live;
    throw new AttestationError("the arbiter did not return a TDX attestation");
  }
  if (last && last.quote === live.quote && last.appCompose === live.appCompose) return last;
  const result = await verifyArbiterAttestation(live, { verifyQuote, publishedComposeHashes: published });
  const verified: Attestation = { ...live, verifiedAt: Math.floor(Date.now() / 1000), tcbStatus: result.tcbStatus };
  await writeState(db, "attestation", JSON.stringify(verified));
  return verified;
}

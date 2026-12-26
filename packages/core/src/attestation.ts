// Checking the arbiter's enclave attestation (Intel TDX on Phala Cloud / dstack).
//
// The arbiter publishes: its two public keys, a TDX quote, dstack's event log and the deployed
// app-compose document. A verifier accepts the keys only if all of this holds:
//   1. The quote is genuine: Intel's DCAP signature chain checks out and the TCB is acceptable
//      (done by an injected `verifyQuote`, e.g. @phala/dcap-qvl, so this file stays dependency-free).
//   2. The quote's report data starts with reportDataOf(keys): the keys were made inside this enclave.
//   3. Replaying the event log's IMR 3 events gives the quote's RTMR3, and each dstack runtime event's
//      digest matches its own name and payload, so the log is the one the enclave measured.
//   4. The "compose-hash" event equals sha256(app-compose) and is one we published: it is our code
//      (the compose pins the arbiter image by its sha256 digest).
//
// Runtime event digests follow dstack's cc-eventlog (runtime_events.rs):
//   v1: SHA-384(event_type as u32 little-endian || ":" || name || ":" || payload bytes)
//   v2: SHA-384(JCS({"name","payload": hex,"type"}))
// RTMR3 = fold of SHA-384(rtmr || digest), starting from 48 zero bytes.

import { keccak256, toHex } from "viem";

export const DSTACK_RUNTIME_EVENT_TYPE = 0x08000001;

/**
 * The 32 bytes the quote's report data starts with: a hash over the public keys. An arbiter with a
 * format v2 (X-Wing) sealing key binds all three under the "v2" label; one without binds the two
 * v1 keys as before, so a v1 attestation still verifies.
 */
export function reportDataOf(sealingPublicKey: string, signer: string, sealingPublicKeyV2?: string | null, verdictPublicKeyPq?: string | null): `0x${string}` {
  if (verdictPublicKeyPq) {
    // v3 (arbiter 0.6.0): also binds the ML-DSA-65 verdict key. Needs the v2 sealing key.
    if (!sealingPublicKeyV2) throw new TypeError("a v3 attestation needs the v2 sealing key");
    return keccak256(toHex(`enclaus-arbiter:v3|${sealingPublicKey.toLowerCase()}|${sealingPublicKeyV2.toLowerCase()}|${signer.toLowerCase()}|${verdictPublicKeyPq.toLowerCase()}`));
  }
  if (sealingPublicKeyV2) {
    return keccak256(toHex(`enclaus-arbiter:v2|${sealingPublicKey.toLowerCase()}|${sealingPublicKeyV2.toLowerCase()}|${signer.toLowerCase()}`));
  }
  return keccak256(toHex(`enclaus-arbiter:v1|${sealingPublicKey.toLowerCase()}|${signer.toLowerCase()}`));
}

export interface ArbiterAttestationDoc {
  mode: "SIMULATED" | "TDX";
  sealingPublicKey: string;
  /** Format v2 sealing key (X-Wing, hex, 1216 bytes), when the arbiter has one. */
  sealingPublicKeyV2?: string | null;
  signer: string;
  /** ML-DSA-65 verdict key (hex, 1952 bytes), arbiter 0.6.0 and later. */
  verdictPublicKeyPq?: string | null;
  /** TDX quote, hex. */
  quote: string | null;
  /** dstack event log, JSON text. */
  eventLog: string | null;
  appCompose: string | null;
  composeHash: string | null;
}

/** What a DCAP verifier returns that matters here. */
export interface QuoteCheck {
  /** Intel TCB status, e.g. "UpToDate". */
  status: string;
  reportData: Uint8Array;
  rtMr3: Uint8Array;
}

export interface AttestationResult {
  tcbStatus: string;
  composeHash: string;
  sealingPublicKey: string;
  /** Present only when the quote binds it. */
  sealingPublicKeyV2: string | null;
  signer: string;
  /** Present only when the quote binds it (v3). */
  verdictPublicKeyPq: string | null;
}

export class AttestationError extends Error {}

/** TCB statuses accepted: up to date, or needing only software hardening (Intel's advisories apply). */
const ACCEPTED_TCB = new Set(["UpToDate", "SWHardeningNeeded"]);

interface EventLogEntry {
  imr: number;
  event_type: number;
  digest: string;
  event: string;
  event_payload: string;
  version?: number;
}

export async function verifyArbiterAttestation(
  doc: ArbiterAttestationDoc,
  options: { verifyQuote: (quote: Uint8Array) => Promise<QuoteCheck>; publishedComposeHashes: string[] },
): Promise<AttestationResult> {
  if (doc.mode !== "TDX") throw new AttestationError("the arbiter is not running in an enclave");
  if (!doc.quote || !doc.eventLog || !doc.appCompose || !doc.composeHash) throw new AttestationError("the attestation is incomplete");

  // 1. Genuine quote.
  const checked = await options.verifyQuote(fromHex(doc.quote));
  if (!ACCEPTED_TCB.has(checked.status)) throw new AttestationError(`the enclave's Intel TCB status is ${checked.status}`);

  // 2. The keys were made inside it.
  const expected = fromHex(reportDataOf(doc.sealingPublicKey, doc.signer, doc.sealingPublicKeyV2, doc.verdictPublicKeyPq));
  if (!equal(checked.reportData.slice(0, 32), expected)) throw new AttestationError("the quote does not bind these keys");

  // 3. The event log is the measured one.
  let entries: EventLogEntry[];
  try {
    entries = (JSON.parse(doc.eventLog) as EventLogEntry[]).filter((entry) => entry.imr === 3);
  } catch {
    throw new AttestationError("the event log is not valid JSON");
  }
  let rtmr: Uint8Array = new Uint8Array(48);
  for (const entry of entries) {
    const digest = fromHex(entry.digest);
    if (entry.event_type === DSTACK_RUNTIME_EVENT_TYPE && !equal(await runtimeEventDigest(entry), digest)) {
      throw new AttestationError(`event "${entry.event}" does not match its digest`);
    }
    rtmr = await sha384(concat(rtmr, digest));
  }
  if (!equal(rtmr, checked.rtMr3)) throw new AttestationError("the event log does not replay to the quote's RTMR3");

  // 4. It runs our published setup.
  const composeEvents = entries.filter((entry) => entry.event === "compose-hash");
  if (composeEvents.length !== 1) throw new AttestationError("the event log has no single compose-hash event");
  const measured = composeEvents[0].event_payload.toLowerCase().replace(/^0x/, "");
  const computed = toHexString(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(doc.appCompose))));
  if (measured !== computed || doc.composeHash.toLowerCase().replace(/^0x/, "") !== computed) {
    throw new AttestationError("the app-compose document does not match the measured compose hash");
  }
  const published = options.publishedComposeHashes.map((hash) => hash.trim().toLowerCase().replace(/^0x/, "")).filter(Boolean);
  if (!published.includes(computed)) throw new AttestationError(`compose hash ${computed} is not a published Enclaus arbiter build`);

  return { tcbStatus: checked.status, composeHash: computed, sealingPublicKey: doc.sealingPublicKey.toLowerCase(), sealingPublicKeyV2: doc.sealingPublicKeyV2?.toLowerCase() ?? null, signer: doc.signer, verdictPublicKeyPq: doc.verdictPublicKeyPq?.toLowerCase() ?? null };
}

/** dstack runtime event digest (cc-eventlog runtime_events.rs, v1 and v2). */
export async function runtimeEventDigest(entry: { event: string; event_payload: string; version?: number }): Promise<Uint8Array> {
  const payload = fromHex(entry.event_payload);
  if ((entry.version ?? 1) === 2) {
    // JCS of {"name","payload","type"}: keys sorted, no spaces; the values here need no escaping beyond JSON.stringify.
    const json = `{"name":${JSON.stringify(entry.event)},"payload":${JSON.stringify(toHexString(payload))},"type":${DSTACK_RUNTIME_EVENT_TYPE}}`;
    return sha384(new TextEncoder().encode(json));
  }
  const type = new Uint8Array(4);
  new DataView(type.buffer).setUint32(0, DSTACK_RUNTIME_EVENT_TYPE, true);
  const colon = new TextEncoder().encode(":");
  return sha384(concat(type, colon, new TextEncoder().encode(entry.event), colon, payload));
}

async function sha384(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-384", data as Uint8Array<ArrayBuffer>));
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new AttestationError("bad hex in the attestation");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHexString(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// Kestrel scan from the browser: the pure parts. The scan API (kestrel.enclaus.dev) answers a scan with a result,
// or with HTTP 402 and a payment offer (x402 "exact", USDG on Robinhood Chain). A free scan needs a holder pass;
// otherwise the user can pay 0.10 USDG by signing one EIP-3009 authorisation (no transaction from the user's wallet:
// the scan API's relayer submits it and pays the gas).
//
// Safety: the browser signs only an offer for USDG on Robinhood Chain that is at most MAX_SCAN_PRICE, and only
// after the user pressed "Pay". A changed or hostile offer is refused here, not trusted.

import { type Address, type Hex, getAddress, isAddress, toHex } from "viem";

export const SCAN_API_URL = "https://kestrel.enclaus.dev";
/** Same limits as the scan API: characters of code (comments do not count), and the raw size as sent. */
export const SCAN_MAX_SOURCE_CHARS = 100_000;
export const SCAN_MAX_RAW_CHARS = 400_000;
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const NETWORK = "eip155:4663";
export const CHAIN_ID = 4663;
/** The scan costs 0.10 USDG; the page refuses to sign more than 0.25, whatever the API asks. */
export const MAX_SCAN_PRICE = 250_000n;

export interface Offer {
  amount: bigint;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  domain: { name: string; version: string };
  /** The offer exactly as the API sent it; it goes back unchanged inside the payment. */
  accepted: Record<string, unknown>;
}

const utf8 = new TextEncoder();
const fromBase64 = (value: string) => new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
const toBase64 = (text: string) => btoa(Array.from(utf8.encode(text), (b) => String.fromCharCode(b)).join(""));

/** Reads the PAYMENT-REQUIRED header (base64 JSON). Null when it is missing or not a usable offer. */
export function parseOffer(header: string | null): Offer | null {
  if (!header) return null;
  try {
    const accepted = JSON.parse(fromBase64(header))?.accepts?.[0] as Record<string, unknown> | undefined;
    if (!accepted || accepted.scheme !== "exact") return null;
    const extra = accepted.extra as { name?: unknown; version?: unknown } | undefined;
    if (typeof accepted.network !== "string" || typeof accepted.asset !== "string" || !isAddress(accepted.asset)) return null;
    if (typeof accepted.payTo !== "string" || !isAddress(accepted.payTo)) return null;
    if (typeof extra?.name !== "string" || typeof extra?.version !== "string") return null;
    const amount = BigInt(String(accepted.amount));
    if (amount <= 0n) return null;
    return {
      amount,
      asset: getAddress(accepted.asset),
      payTo: getAddress(accepted.payTo),
      maxTimeoutSeconds: typeof accepted.maxTimeoutSeconds === "number" ? accepted.maxTimeoutSeconds : 120,
      domain: { name: extra.name, version: extra.version },
      accepted,
    };
  } catch {
    return null;
  }
}

/** Why this offer must not be signed, or null when it is the scan price in USDG on Robinhood Chain. */
export function refuseOffer(offer: Offer): string | null {
  if (offer.accepted.network !== NETWORK) return "The scan API asked for a payment on a network other than Robinhood Chain, so nothing was signed.";
  if (offer.asset.toLowerCase() !== USDG.toLowerCase()) return "The scan API asked for a token other than USDG, so nothing was signed.";
  if (offer.amount > MAX_SCAN_PRICE) return `The scan API asked for ${formatUsdg(offer.amount)} USDG, more than the ${formatUsdg(MAX_SCAN_PRICE)} this page will sign, so nothing was signed.`;
  return null;
}

/** USDG has 6 decimals: 100000 -> "0.10". */
export function formatUsdg(atomic: bigint): string {
  const whole = atomic / 1_000_000n;
  const cents = ((atomic % 1_000_000n) / 10_000n).toString().padStart(2, "0");
  return `${whole}.${cents}`;
}

export interface Authorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

/** The EIP-3009 authorisation to sign, valid for at most two minutes. */
export function buildAuthorization(offer: Offer, from: Address, nowSeconds: bigint, nonceBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32))): Authorization {
  return {
    from,
    to: offer.payTo,
    value: offer.amount,
    validAfter: nowSeconds - 30n,
    validBefore: nowSeconds + BigInt(Math.min(offer.maxTimeoutSeconds, 120)),
    nonce: toHex(nonceBytes),
  };
}

export const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export const authorizationDomain = (offer: Offer) => ({ name: offer.domain.name, version: offer.domain.version, chainId: CHAIN_ID, verifyingContract: offer.asset });

/** The PAYMENT-SIGNATURE header value: base64 JSON, the offer echoed back with the signed authorisation. */
export function paymentHeader(offer: Offer, authorization: Authorization, signature: Hex): string {
  return toBase64(
    JSON.stringify({
      x402Version: 2,
      accepted: offer.accepted,
      payload: {
        signature,
        authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() },
      },
    }),
  );
}

/** PAYMENT-RESPONSE: the transaction that took the payment, when there was one. */
export function paymentTransaction(header: string | null): string | null {
  if (!header) return null;
  try {
    const tx = JSON.parse(fromBase64(header))?.transaction;
    return typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) ? tx : null;
  } catch {
    return null;
  }
}

// ---------- The result ----------

export interface ScanResult {
  found: boolean;
  summary: string;
  exploitSource: string | null;
  tried: number;
  durationMs: number;
  functionsSeen: string[];
  reason: string | null;
}

export function parseScanResult(value: unknown): ScanResult | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.found !== "boolean" || typeof v.summary !== "string") return null;
  return {
    found: v.found,
    summary: v.summary,
    exploitSource: typeof v.exploitSource === "string" ? v.exploitSource : null,
    tried: typeof v.tried === "number" ? v.tried : 0,
    durationMs: typeof v.durationMs === "number" ? v.durationMs : 0,
    functionsSeen: Array.isArray(v.functionsSeen) ? v.functionsSeen.filter((f): f is string => typeof f === "string").slice(0, 50) : [],
    reason: typeof v.reason === "string" ? v.reason : null,
  };
}

/** A card title that never says more than the result does. */
export function resultHeading(result: ScanResult): string {
  if (result.found) return "Kestrel found a working exploit";
  if (result.tried === 0) return "No result";
  return "No working exploit found";
}

export const NOT_AN_AUDIT = "A scan is not an audit: finding nothing does not prove the contract is safe.";

// ---------- Scan by address (free, no wallet) ----------

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export type AddressScanAnswer =
  | { ok: true; result: ScanResult; contractName: string; compiler: string; shareId?: string }
  | ({ ok: false; text: string; kind: "multi-file" | "not-verified" | "limit" | "busy" | "other"; shareId?: string } & CouldNotCheck);

/** Id of a shared result (scan API: 16 random bytes, base64url). The page builds its own link from it. */
export const SHARE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const shareIdOf = (v: Record<string, unknown>) => (typeof v.shareId === "string" && SHARE_ID_RE.test(v.shareId) ? { shareId: v.shareId } : {});
/** Path of the public page for a shared result. */
export const sharePath = (id: string) => `/app/scan/${id}`;

/** Which step of a scan stopped and what to do next, as the scan API sends them on a could-not-check answer. */
export type CouldNotCheck = { step?: ScanStep; nextStep?: string };
export type ScanStep = "lookup" | "flatten" | "compile" | "setup" | "search";

export const SCAN_STEP_LABEL: Record<ScanStep, string> = {
  lookup: "Fetching the verified source",
  flatten: "Joining the source files into one",
  compile: "Compiling",
  setup: "Deploying it on a fresh local chain",
  search: "Trying candidate exploits",
};

/** Reads step and nextStep from an error body, dropping anything unknown or oversized. */
export function couldNotCheckOf(body: unknown): CouldNotCheck {
  const v = (body ?? {}) as Record<string, unknown>;
  const out: CouldNotCheck = {};
  if (typeof v.step === "string" && Object.hasOwn(SCAN_STEP_LABEL, v.step)) out.step = v.step as ScanStep;
  if (typeof v.nextStep === "string" && v.nextStep.length > 0) out.nextStep = v.nextStep.slice(0, 400);
  return out;
}

/** Reads the scan API's answer to GET /v1/scan-address/<address> into something the page can show. */
export function parseAddressScan(status: number, body: unknown): AddressScanAnswer {
  const v = (body ?? {}) as Record<string, unknown>;
  const text = typeof v.error === "string" ? v.error : `The scan API answered ${status}.`;
  if (status === 200) {
    const result = parseScanResult(body);
    if (!result) return { ok: false, text: "The scan API sent an answer this page cannot read.", kind: "other" };
    return { ok: true, result, contractName: typeof v.contractName === "string" ? v.contractName : "", compiler: typeof v.compiler === "string" ? v.compiler : "", ...(result.found ? {} : shareIdOf(v)) };
  }
  const why = { ...couldNotCheckOf(body), ...shareIdOf(v) };
  if (status === 422) return { ok: false, text, kind: v.kind === "multi-file" ? "multi-file" : "not-verified", ...why };
  if (status === 429) return { ok: false, text, kind: "limit" };
  if (status === 503) return { ok: false, text, kind: "busy", ...why };
  return { ok: false, text, kind: "other", ...why };
}

// ---------- Shared result page (/app/scan/<id>) ----------

/** A result someone chose to share: never a scan where an attack worked (the scan API keeps none). */
export interface SharedScanResult {
  id: string;
  scannedAt: string;
  address: string;
  outcome: "none-found" | "could-not-check";
  contractName?: string;
  compiler?: string;
  proxy?: string;
  implementation?: string;
  tried?: number;
  conditionsCount?: number;
  summary?: string;
  message?: string;
  step?: ScanStep;
  nextStep?: string;
}

/** Reads GET /v1/scan-result/<id> into what the page shows, or null when it is not a usable result. */
export function parseSharedResult(body: unknown): SharedScanResult | null {
  const v = (body ?? {}) as Record<string, unknown>;
  const text = (key: string, max = 400) => (typeof v[key] === "string" && (v[key] as string).length > 0 ? (v[key] as string).slice(0, max) : undefined);
  const id = text("id");
  const scannedAt = text("scannedAt");
  const address = text("address");
  if (!id || !SHARE_ID_RE.test(id) || !scannedAt || Number.isNaN(Date.parse(scannedAt)) || !address || !ADDRESS_RE.test(address)) return null;
  if (v.outcome !== "none-found" && v.outcome !== "could-not-check") return null;
  const implementation = text("implementation");
  const out: SharedScanResult = { id, scannedAt, address, outcome: v.outcome, contractName: text("contractName", 120), compiler: text("compiler", 60), proxy: text("proxy", 120), implementation: implementation && ADDRESS_RE.test(implementation) ? implementation : undefined };
  if (v.outcome === "none-found") {
    if (typeof v.tried !== "number" || v.tried <= 0) return null;
    return { ...out, tried: v.tried, conditionsCount: Array.isArray(v.conditionsChecked) ? v.conditionsChecked.length : undefined, summary: text("summary", 1000) };
  }
  return { ...out, message: text("message", 1000), ...couldNotCheckOf(v) };
}

import { getAddress, isAddress, type Address } from "viem";

/**
 * An optional, unofficial check of the contracts a Mortise call adapter would list, run by the owner before the adapter is created: the
 * list never changes afterwards. Each unique target goes to Enclaus's free scan by address, a third-party service
 * outside Mortise, which fetches the contract's verified source and tries candidate exploits against it on a fresh
 * local chain. Nothing here runs on its own or blocks anything: the owner calls it, reads the verdicts and decides.
 *
 * A verdict is a hint, never a guarantee: `none-found` does not show a contract cannot be broken, only that this
 * search found no working exploit. The service's exploit code is never returned here.
 */

/** Anything with a `target` address works: a Mortise call spec, or `{ target }`. */
export interface CallTarget {
  target: string;
}

export const TARGET_CHECK_URL = "https://kestrel.enclaus.dev";
/** Sent as X-Enclaus-Client, so the service can count checks made through this package (a number only). */
export const TARGET_CHECK_CLIENT = "mortise-check/0.1.0";

/** What every verdict carries, whatever it says. */
export const TARGET_CHECK_LIMITS: readonly string[] = [
  "A third-party scan (Enclaus), not a review of the contract by Mortise.",
  "none-found means this search found no working exploit; it does not show the contract cannot be broken.",
  "Only verified contracts can be checked; an unverified target, or one that needs a complex setup, comes back could-not-check.",
  "The service sees which addresses are checked.",
];

export type TargetVerdict = "exploit-found" | "none-found" | "could-not-check";

export interface TargetCheck {
  target: Address;
  verdict: TargetVerdict;
  /** Always true: no verdict here is a proof that the contract is sound. */
  notProofSafe: true;
  /** The verified contract's name, when the service read it. */
  contract?: string;
  /** Candidate exploits the service tried. */
  tried?: number;
  /** The service's one-line summary (exploit-found, none-found) or why it could not check. */
  reason?: string;
  /** For could-not-check: not-verified, rate-limited, busy, unscannable, unreachable, unknown-partner-key or the service's own kind. */
  kind?: string;
}

export interface TargetCheckOptions {
  /** The service's base URL; TARGET_CHECK_URL unless given. */
  scanUrl?: string;
  /** A partner key from Enclaus, sent as X-Partner-Key: checks then use that key's daily quota instead of the free per-IP one. */
  partnerKey?: string;
  /** Per target, in milliseconds; 150 s unless given (a scan can take a while). */
  timeoutMs?: number;
  /** The fetch to use; the global fetch unless given. */
  fetch?: typeof fetch;
}

/** The unique targets of a list, in first-seen order, checksummed. */
export function callTargets(specs: CallTarget[]): Address[] {
  const seen = new Map<string, Address>();
  for (const spec of specs) {
    if (!isAddress(spec.target, { strict: false })) throw new Error(`not an address: ${String(spec.target)}`);
    const key = spec.target.toLowerCase();
    if (!seen.has(key)) seen.set(key, getAddress(spec.target));
  }
  return [...seen.values()];
}

const KINDS: Record<number, string> = { 400: "unscannable", 401: "unknown-partner-key", 422: "not-verified", 429: "rate-limited", 503: "busy" };

/** One answer of the service as a verdict. Pure. */
export function targetVerdict(target: Address, status: number, body: Record<string, unknown>): TargetCheck {
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
  if (status === 200) {
    return {
      target,
      verdict: body.found === true ? "exploit-found" : "none-found",
      notProofSafe: true,
      contract: text(body.contractName),
      tried: typeof body.tried === "number" ? body.tried : undefined,
      reason: text(body.summary),
    };
  }
  return { target, verdict: "could-not-check", notProofSafe: true, kind: text(body.kind) ?? KINDS[status] ?? `http-${status}`, reason: text(body.error) ?? `the service answered ${status}` };
}

/**
 * Checks each unique target of `specs`, one after another, and returns a verdict per target with the limits that come
 * with every verdict. Never throws for a target: a service that cannot be reached gives could-not-check / unreachable.
 */
export async function checkCallTargets(specs: CallTarget[], o: TargetCheckOptions = {}): Promise<{ checks: TargetCheck[]; limits: readonly string[] }> {
  const base = (o.scanUrl ?? TARGET_CHECK_URL).replace(/\/+$/, "");
  const doFetch = o.fetch ?? fetch;
  const key = o.partnerKey?.trim();
  const headers: Record<string, string> = { accept: "application/json", "x-enclaus-client": TARGET_CHECK_CLIENT, ...(key ? { "x-partner-key": key } : {}) };
  const checks: TargetCheck[] = [];
  for (const target of callTargets(specs)) {
    try {
      const response = await doFetch(`${base}/v1/scan-address/${target}`, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 150_000) });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      checks.push(targetVerdict(target, response.status, body));
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timeout" : err instanceof Error ? err.message : String(err);
      checks.push({ target, verdict: "could-not-check", notProofSafe: true, kind: "unreachable", reason: `the service could not be reached (${reason})` });
    }
  }
  return { checks, limits: TARGET_CHECK_LIMITS };
}

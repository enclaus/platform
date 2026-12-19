// The arbiter's attestation, checked in the visitor's own browser instead of only by our Worker.
//
// What this adds: the Worker verifies the Intel TDX quote before it lets anyone seal, but a visitor had to trust the
// Worker's word. Here the browser fetches the same attestation, the list of published builds from the public GitHub
// repo (not from our server), and the collateral from Phala's PCCS, and runs the same checks as the Worker
// (verifyArbiterAttestation in @enclaus/core): Intel's signature on the quote, the keys bound in the report data,
// the event log replayed to RTMR3, and a compose hash that is on the published list.
//
// What it does not add, said plainly: you still trust Intel TDX and the cloud host's key service; the keys belong to
// the Phala app, not one build; and the collateral comes through Phala's PCCS. Intel signs the collateral, so the PCCS
// cannot forge it, but it could serve an old copy, so a very recent revocation could be missed.
//
// Two outcomes are kept apart on purpose: "failed" means the attestation was read and does not hold (a mismatch the
// form must not seal through), "unavailable" means something needed could not be fetched (a warning, not proof).

import { type ArbiterAttestationDoc, AttestationError, type AttestationResult, type QuoteCheck, verifyArbiterAttestation } from "@enclaus/core";

export const PUBLISHED_URL = "https://raw.githubusercontent.com/enclaus/platform/main/arbiter/enclave/PUBLISHED.md";
export const PCCS_URL = "https://pccs.phala.network";

/** Something the check needs could not be fetched. Not evidence against the attestation. */
export class BrowserVerifyUnavailable extends Error {}

/**
 * The compose hashes the public repo lists as current: table rows whose first cell does not say "(retired)" and whose
 * second cell is one 64-hex value in backticks.
 */
export function parsePublishedHashes(markdown: string): string[] {
  const hashes: string[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.trimStart().startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    if (/retired/i.test(cells[1] ?? "")) continue;
    const match = /^`([0-9a-f]{64})`$/i.exec(cells[2] ?? "");
    if (match) hashes.push(match[1].toLowerCase());
  }
  return hashes;
}

export interface BrowserVerifyDeps {
  /** The text of PUBLISHED.md from the public repo. */
  fetchPublished(): Promise<string>;
  /** Intel DCAP verification of the quote. Throws BrowserVerifyUnavailable when the collateral cannot be fetched. */
  verifyQuote(quote: Uint8Array): Promise<QuoteCheck>;
}

export type BrowserVerdict =
  | { state: "verified"; result: AttestationResult; builds: number; checkedAt: number }
  | { state: "failed"; why: string }
  | { state: "unavailable"; why: string };

export async function verifyInBrowser(doc: ArbiterAttestationDoc, deps: BrowserVerifyDeps, now = Date.now()): Promise<BrowserVerdict> {
  let published: string[];
  try {
    published = parsePublishedHashes(await deps.fetchPublished());
  } catch {
    return { state: "unavailable", why: "The list of published builds could not be read from GitHub." };
  }
  if (published.length === 0) return { state: "unavailable", why: "The list of published builds from GitHub had no current build in it." };

  try {
    const result = await verifyArbiterAttestation(doc, { verifyQuote: deps.verifyQuote, publishedComposeHashes: published });
    return { state: "verified", result, builds: published.length, checkedAt: Math.floor(now / 1000) };
  } catch (caught) {
    if (caught instanceof BrowserVerifyUnavailable) return { state: "unavailable", why: caught.message };
    if (caught instanceof AttestationError) return { state: "failed", why: caught.message };
    // The quote verifier itself rejected the quote (bad signature, expired collateral, malformed).
    return { state: "failed", why: `Intel's quote check failed: ${caught instanceof Error ? caught.message : String(caught)}`.slice(0, 300) };
  }
}

/** The real thing: GitHub for the list, Phala's PCCS for collateral, @phala/dcap-qvl (loaded only when a check runs). */
export function browserDeps(): BrowserVerifyDeps {
  return {
    async fetchPublished() {
      const response = await fetch(PUBLISHED_URL, { cache: "no-store", referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      return response.text();
    },
    async verifyQuote(quote) {
      const dcap = await import("@phala/dcap-qvl");
      let collateral;
      try {
        collateral = await dcap.getCollateral(PCCS_URL, quote);
      } catch {
        throw new BrowserVerifyUnavailable("Intel's collateral could not be fetched from our enclave host's service.");
      }
      const verified = dcap.verify(quote, collateral, Math.floor(Date.now() / 1000));
      const td = verified.report.asTd10() ?? verified.report.asTd15()?.base ?? verified.report.asTd15Ex()?.base.base;
      if (!td) throw new AttestationError("the quote is not a TDX quote");
      return { status: String(verified.status), reportData: td.reportData, rtMr3: td.rtMr3 };
    },
  };
}

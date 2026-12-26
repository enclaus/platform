// A shared Kestrel scan result: one scan by address, as it answered at the time shown. Only "none found"
// and "could not check" exist here; a scan where an attack worked is never stored, so it has no page.
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { PageHead } from "@/components/PageHead";
import { NOT_AN_AUDIT, SCAN_API_URL, SCAN_STEP_LABEL, SHARE_ID_RE, type SharedScanResult, parseSharedResult } from "@/lib/kestrel-scan";
import { EXPLORER, shortAddress } from "@/lib/task-view";

export const dynamic = "force-dynamic";

/** One fetch per request, shared by the metadata and the page. */
const loadResult = cache(async (id: string): Promise<SharedScanResult | null> => {
  if (!SHARE_ID_RE.test(id)) return null;
  try {
    const response = await fetch(`${SCAN_API_URL}/v1/scan-result/${id}`, { cache: "no-store" });
    if (!response.ok) return null;
    return parseSharedResult(await response.json());
  } catch {
    return null;
  }
});

const nameOf = (result: SharedScanResult) => result.contractName || shortAddress(result.address);
const headline = (result: SharedScanResult) => (result.outcome === "none-found" ? `No working exploit found in ${nameOf(result)}` : `Kestrel could not check ${nameOf(result)}`);
const whenUtc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const result = await loadResult((await params).id);
  if (!result) return { title: "Scan result" };
  const description = result.outcome === "none-found"
    ? `Kestrel ran ${result.tried} candidate exploits against ${nameOf(result)} on Robinhood Chain (${whenUtc(result.scannedAt)}) and none worked. A scan, not an audit.`
    : `Kestrel could not check ${nameOf(result)} on Robinhood Chain (${whenUtc(result.scannedAt)})${result.step ? `: it stopped at "${SCAN_STEP_LABEL[result.step]}"` : ""}.`;
  return { title: headline(result), description, openGraph: { title: headline(result), description }, twitter: { card: "summary", title: headline(result), description } };
}

export default async function SharedScanPage({ params }: { params: Promise<{ id: string }> }) {
  const result = await loadResult((await params).id);
  if (!result) notFound();
  const noneFound = result.outcome === "none-found";

  return (
    <>
      <PageHead
        eyebrow="Kestrel scan result"
        title={headline(result)}
        lead={noneFound
          ? "Kestrel fetched this contract's verified source and tried to actually break it on a fresh local chain. None of the candidate exploits it ran worked. That is a narrow result, not an audit."
          : "Kestrel fetched this contract to scan it, but could not get as far as trying exploits. The step it stopped at and what can be done are below."}
      />

      <div className="table-wrap" style={{ marginBottom: "var(--space-5)" }}>
        <table className="data">
          <tbody>
            <tr><td className="cell-title"><b>Contract</b></td><td className="num right">{result.contractName || "Not known"}{result.compiler ? `, solc ${result.compiler}` : ""}</td></tr>
            <tr><td className="cell-title"><b>Address</b></td><td className="num right"><a className="tx-link" href={`${EXPLORER}/address/${result.address}`} target="_blank" rel="noreferrer">{result.address}</a></td></tr>
            {result.proxy ? (
              <tr><td className="cell-title"><b>Behind a proxy</b></td><td className="num right">{result.proxy}{result.implementation ? <>, scanned the contract behind it at <a className="tx-link" href={`${EXPLORER}/address/${result.implementation}`} target="_blank" rel="noreferrer">{shortAddress(result.implementation)}</a></> : null}</td></tr>
            ) : null}
            <tr><td className="cell-title"><b>Scanned</b></td><td className="num right">{whenUtc(result.scannedAt)}</td></tr>
            {noneFound ? (
              <>
                <tr><td className="cell-title"><b>Candidate exploits run</b></td><td className="num right">{result.tried}, none worked</td></tr>
                {result.conditionsCount ? <tr><td className="cell-title"><b>Outcomes checked</b></td><td className="num right">{result.conditionsCount}</td></tr> : null}
              </>
            ) : (
              <tr><td className="cell-title"><b>Stopped at</b></td><td className="num right">{result.step ? SCAN_STEP_LABEL[result.step] : "Before the search"}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <section className="block">
        {noneFound ? (
          <>
            {result.summary ? <p>{result.summary}</p> : null}
            <p className="hint">The scan ran on a fresh local copy set up by Kestrel, not on the live contract or its real state. A search by fixed patterns, not an AI opinion.{result.summary ? null : ` ${NOT_AN_AUDIT}`}</p>
          </>
        ) : (
          <>
            {result.message ? <p>{result.message}</p> : null}
            {result.nextStep ? <p><strong>What you can do:</strong> {result.nextStep}</p> : null}
          </>
        )}
        <p className="hint">This page shows one scan, at the time above. Kestrel changes, so a scan today can differ. <Link href="/app/scan">Scan a contract</Link>.</p>
      </section>
    </>
  );
}

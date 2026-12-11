// Public, versioned market metrics: live numbers from the app's database and the scan API, every
// figure checkable (the JSON is at /api/metrics; each money total links to its transactions). No
// sign in. Modelled on the "every figure checkable" metrics endpoints agents already read.
import type { Metadata } from "next";
import "../../styles/stats.css";
import "../../styles/metrics.css";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { database } from "@/lib/env";
import { collectMetrics } from "@/lib/metrics-live";
import { proofTaskIds } from "@/lib/proof";
import { EXPLORER } from "@/lib/task-view";

export const metadata: Metadata = {
  title: "Metrics",
  description: "Live, versioned numbers from Enclaus: contract checks, tasks posted, exploits proven, and USDG paid and refunded, every figure checkable against its transaction.",
};
export const dynamic = "force-dynamic";

const num = (value: number) => value.toLocaleString("en-US");
const pct = (share: number | null) => (share === null ? "–" : `${(share * 100).toFixed(1)}%`);
const txLabel = (hash: string) => `${hash.slice(0, 10)}…${hash.slice(-8)}`;
const dayShort = (value: string) => value.slice(5); // MM-DD

export default async function MetricsPage() {
  const [m, proofs] = await Promise.all([collectMetrics(database()), proofTaskIds(database())]);
  const scans = m.scans.available ? m.scans : null;
  const tile = (label: string, value: string | number, note?: string) => (
    <div className="tile" key={label}><span>{label}</span><b>{value}</b>{note ? <small>{note}</small> : null}</div>
  );
  // Days with any activity, newest first, for the daily table (hides the long empty tail).
  const activeDays = m.daily.filter(
    (d) => d.tasksPosted || d.exploitsSubmitted || d.exploitsProven || Number(d.usdgPaid) > 0 || Number(d.usdgRefunded) > 0 || (d.scans && (d.scans.addressChecks || d.scans.partnerChecks || d.scans.paidScans || d.scans.freeScans)),
  );

  const taskLink = (id: string) => (proofs.has(id) ? <a href={`/proof/${id}`}>{id}</a> : <a href={`/app/tasks/${id}`}>{id}</a>);

  return (
    <div className="stats-page">
      <SiteHeader />
      <main className="stats">
        <div className="stats__head">
          <div>
            <span className="eyebrow">Market</span>
            <h1 className="display">Metrics</h1>
            <p>Live numbers from Enclaus, every figure checkable. Only public facts are counted: task states, kinds, bounties, dates and transactions, verdict outcomes, and the scan API&apos;s daily counts. Nothing sealed is read.</p>
          </div>
          <p className="stats__meta">
            v{m.v} · updated {new Date(m.asOf * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC<br />
            {m.block === null ? "chain head unavailable" : `block ${num(m.block)}`}<br />
            <a href="/api/metrics">JSON for agents</a>
          </p>
        </div>
        <p className="stats__note">
          <strong>Pilot</strong> Bounties are capped at 50 USDG while the escrow contract has had no outside review. The arbiter runs in an Intel TDX enclave. Scans run on Enclaus&apos;s server, not in an enclave, and a scan that finds nothing proves nothing.
          {m.excludesInternalWallets ? ` Tasks involving our own ${m.excludesInternalWallets} test wallets are left out.` : ""}
        </p>

        <section className="stats__group" aria-labelledby="m-scans">
          <h2 id="m-scans">Contract checks by address</h2>
          {scans ? (
            <>
              <div className="tiles">
                {tile("Address checks", num(scans.totals.addressChecks), "free, by address")}
                {tile("Partner checks", num(scans.totals.partnerChecks), "with a partner key")}
                {tile("Paid scans", num(scans.totals.paidScans), "x402, 0.10 USDG")}
                {tile("Free scans", num(scans.totals.freeScans), "holder pass")}
                {tile("Exploits found", num(scans.totals.exploitsFound), "across all checks")}
              </div>
              <p className="metrics-note">{scans.note}</p>
            </>
          ) : (
            <p className="stats__empty">The scan API&apos;s usage counts are rolling out and were not reachable when this page was built. The other figures below are live.</p>
          )}
        </section>

        <section className="stats__group" aria-labelledby="m-tasks">
          <h2 id="m-tasks">Tasks posted</h2>
          <div className="tiles">
            {tile("Posted", num(m.totals.tasksPosted))}
            {tile("Exclusive", num(m.totals.tasksByKind.exclusive), "one approved worker")}
            {tile("Contest", num(m.totals.tasksByKind.contest), "open to every wallet")}
            {tile("Source", num(m.totals.tasksByMode.source), "unreleased code")}
            {tile("Deployed", num(m.totals.tasksByMode.deployed), "live contract, on a fork")}
            {tile("Sealed", num(m.totals.tasksByMode.sealed), "target sealed (exclusive)")}
          </div>
          <p className="metrics-note">The target&apos;s mode (unreleased source or a deployed contract) is sealed inside the terms for exclusive tasks, so it is only public for open contests. Exclusive tasks are counted as Sealed, never guessed.</p>
        </section>

        <section className="stats__group" aria-labelledby="m-exploits">
          <h2 id="m-exploits">Exploits</h2>
          <div className="tiles">
            {tile("Submitted", num(m.totals.exploitsSubmitted), "reached a signed verdict")}
            {tile("Proven", num(m.totals.exploitsProven), "condition came true")}
          </div>
        </section>

        <section className="stats__group" aria-labelledby="m-money">
          <h2 id="m-money">Money</h2>
          <div className="tiles">
            {tile("USDG paid", m.totals.usdgPaid, "to workers, all time")}
            {tile("Paid tasks", num(m.totals.paidTasks))}
            {tile("USDG refunded", m.totals.usdgRefunded, "back to requesters")}
            {tile("Refunded tasks", num(m.totals.refundedTasks))}
            {tile("Requesters", num(m.totals.requesters), "wallets that posted")}
            {tile("Workers", num(m.totals.workers), "wallets that took work")}
          </div>
          <p className="metrics-note">Every USDG figure is the sum of the transactions in <a href="#m-onchain">On chain</a> below, each linked to Robinhood Chain&apos;s explorer.</p>
        </section>

        <section className="stats__group" aria-labelledby="m-windows">
          <h2 id="m-windows">Last 7 and 30 days</h2>
          <div className="metrics-scroll">
            <table className="metrics-table">
              <thead><tr><th>Figure</th><th>7 days</th><th>30 days</th></tr></thead>
              <tbody>
                <tr><td>Tasks posted</td><td>{num(m.windows["7d"].tasksPosted)}</td><td>{num(m.windows["30d"].tasksPosted)}</td></tr>
                <tr><td>Exploits submitted</td><td>{num(m.windows["7d"].exploitsSubmitted)}</td><td>{num(m.windows["30d"].exploitsSubmitted)}</td></tr>
                <tr><td>Exploits proven</td><td>{num(m.windows["7d"].exploitsProven)}</td><td>{num(m.windows["30d"].exploitsProven)}</td></tr>
                <tr><td>USDG paid</td><td>{m.windows["7d"].usdgPaid}</td><td>{m.windows["30d"].usdgPaid}</td></tr>
                <tr><td>USDG refunded</td><td>{m.windows["7d"].usdgRefunded}</td><td>{m.windows["30d"].usdgRefunded}</td></tr>
                {scans ? <tr><td>Address + partner checks</td><td>{num(scans.windows["7d"].addressChecks + scans.windows["7d"].partnerChecks)}</td><td>{num(scans.windows["30d"].addressChecks + scans.windows["30d"].partnerChecks)}</td></tr> : null}
                {scans ? <tr><td>Paid scans</td><td>{num(scans.windows["7d"].paidScans)}</td><td>{num(scans.windows["30d"].paidScans)}</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>

        <section className="stats__group" aria-labelledby="m-daily">
          <h2 id="m-daily">Daily (days with activity, last 30)</h2>
          {activeDays.length ? (
            <div className="metrics-scroll">
              <table className="metrics-table">
                <thead><tr><th>Day</th><th>Posted</th><th>Submitted</th><th>Proven</th><th>Paid</th><th>Refunded</th>{scans ? <th>Checks</th> : null}</tr></thead>
                <tbody>
                  {activeDays.map((d) => (
                    <tr key={d.day}>
                      <td>{dayShort(d.day)}</td>
                      <td>{num(d.tasksPosted)}</td>
                      <td>{num(d.exploitsSubmitted)}</td>
                      <td>{num(d.exploitsProven)}</td>
                      <td>{d.usdgPaid}</td>
                      <td>{d.usdgRefunded}</td>
                      {scans ? <td>{num((d.scans?.addressChecks ?? 0) + (d.scans?.partnerChecks ?? 0) + (d.scans?.paidScans ?? 0) + (d.scans?.freeScans ?? 0))}</td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="stats__empty">No activity in the last 30 days yet.</p>
          )}
        </section>

        <section className="stats__group" aria-labelledby="m-rates">
          <h2 id="m-rates">Default rates</h2>
          <div className="tiles">
            {tile("Refunded share", pct(m.defaultRates.refundedShare), "of settled tasks, refunded not paid")}
            {tile("Expired contests", pct(m.defaultRates.expiredContestShare), "of ended contests, no winner")}
          </div>
          <p className="metrics-note">Refunded share is refunded ÷ (paid + refunded): locked tasks where no confirmed exploit was found and the bounty went back. Expired contests is expired ÷ (paid + expired): open contests that ran out of time with no winner.</p>
        </section>

        <section className="stats__group" aria-labelledby="m-onchain">
          <h2 id="m-onchain">On chain</h2>
          {m.onChain.payouts.length ? (
            <div className="metrics-scroll" style={{ marginBottom: "var(--space-4)" }}>
              <table className="payouts">
                <thead><tr><th>Payout task</th><th>USDG</th><th>Release transaction</th><th>Paid</th></tr></thead>
                <tbody>
                  {m.onChain.payouts.map((p) => (
                    <tr key={p.tx}>
                      <td>{taskLink(p.taskId)}</td>
                      <td>{p.usdg}</td>
                      <td><a href={p.txUrl} target="_blank" rel="noreferrer">{txLabel(p.tx)}</a></td>
                      <td>{new Date(p.at * 1000).toISOString().slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="stats__empty">No payouts yet. The first will show here with its release transaction on Robinhood Chain.</p>
          )}
          {m.onChain.refunds.length ? (
            <div className="metrics-scroll">
              <table className="payouts">
                <thead><tr><th>Refund task</th><th>USDG</th><th>Refund transaction</th><th>Refunded</th></tr></thead>
                <tbody>
                  {m.onChain.refunds.map((r) => (
                    <tr key={r.tx}>
                      <td>{taskLink(r.taskId)}</td>
                      <td>{r.usdg}</td>
                      <td><a href={r.txUrl} target="_blank" rel="noreferrer">{txLabel(r.tx)}</a></td>
                      <td>{new Date(r.at * 1000).toISOString().slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <p className="metrics-note">Explorer: <a href={EXPLORER} target="_blank" rel="noreferrer">{EXPLORER.replace("https://", "")}</a>. Each release and refund transaction above can be opened and checked.</p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

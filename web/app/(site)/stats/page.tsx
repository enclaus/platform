// Public market statistics: live numbers from the app's database (lib/stats.ts), no sign in.
import type { Metadata } from "next";
import "../../styles/stats.css";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { type Attestation, arbiterAttestation } from "@/lib/api";
import { database } from "@/lib/env";
import { proofTaskIds } from "@/lib/proof";
import { marketStats } from "@/lib/stats";
import { EXPLORER, usdg } from "@/lib/task-view";

export const metadata: Metadata = {
  title: "Stats",
  description: "Live numbers from the Enclaus market: tasks, bounties locked and paid, exploits checked, and recent payouts.",
};
export const dynamic = "force-dynamic";

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const percent = (share: number | null) => (share === null ? "–" : `${(share * 100).toFixed(1)}%`);
const hours = (value: number | null) => (value === null ? "–" : value < 1 ? "under 1 h" : `${value} h`);

async function arbiterStatus(): Promise<Attestation | null> {
  try {
    return await arbiterAttestation();
  } catch {
    return null;
  }
}

export default async function StatsPage() {
  const [stats, arbiter, proofs] = await Promise.all([marketStats(database()), arbiterStatus(), proofTaskIds(database())]);
  const tile = (label: string, value: string | number, note?: string) => (
    <div className="tile" key={label}><span>{label}</span><b>{value}</b>{note ? <small>{note}</small> : null}</div>
  );
  return (
    <div className="stats-page">
      <SiteHeader />
      <main className="stats">
        <div className="stats__head">
          <div>
            <span className="eyebrow">Market</span>
            <h1 className="display">Stats</h1>
            <p>Live numbers from the Enclaus app. Only public facts are counted: task states, bounties, dates and transactions. Nothing sealed is read.</p>
          </div>
          <p className="stats__meta">
            Updated {new Date(stats.generatedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC, every 5 minutes<br />
            <a href="/api/stats">JSON for agents</a>
          </p>
        </div>
        <p className="stats__note">
          <strong>Pilot</strong> Bounties are capped at 50 USDG while the escrow contract is unaudited. The arbiter runs in an Intel TDX enclave.
          {stats.excludesInternalWallets ? ` Tasks involving our own ${stats.excludesInternalWallets} test wallets are left out.` : ""}
        </p>

        <section className="stats__group" aria-labelledby="stats-market">
          <h2 id="stats-market">Tasks</h2>
          <div className="tiles">
            {tile("Posted", stats.tasks.posted)}
            {tile("Waiting for a worker", stats.tasks.open)}
            {tile("Locked in escrow", stats.tasks.locked)}
            {tile("Paid", stats.tasks.paid)}
            {tile("Refunded or cancelled", stats.tasks.closedUnpaid)}
          </div>
        </section>

        <section className="stats__group" aria-labelledby="stats-money">
          <h2 id="stats-money">Money</h2>
          <div className="tiles">
            {tile("Locked now", stats.money.lockedUsdg, "USDG in escrow")}
            {tile("Paid to workers", stats.money.paidUsdg, "USDG, all time")}
            {tile("Average bounty", stats.money.averageBountyUsdg ?? "–", stats.money.averageBountyUsdg ? "USDG per task" : "no tasks yet")}
          </div>
        </section>

        <section className="stats__group" aria-labelledby="stats-work">
          <h2 id="stats-work">Work</h2>
          <div className="tiles">
            {tile("Exploits checked", stats.work.exploitsSubmitted)}
            {tile("Condition true", percent(stats.work.conditionTrueShare), "of exploits checked")}
            {tile("Attempts per paid task", stats.work.attemptsPerPaidTask === null ? "–" : stats.work.attemptsPerPaidTask.toFixed(1))}
            {tile("Lock to payout", hours(stats.speed.medianLockToPayoutHours), "median")}
          </div>
        </section>

        <section className="stats__group" aria-labelledby="stats-people">
          <h2 id="stats-people">People</h2>
          <div className="tiles">
            {tile("Requesters", stats.people.requesters, "wallets that posted a task")}
            {tile("Workers", stats.people.workers, "wallets that asked for one")}
          </div>
        </section>

        <section className="stats__group" aria-labelledby="stats-payouts">
          <h2 id="stats-payouts">Recent payouts</h2>
          {stats.recentPayouts.length ? (
            <table className="payouts">
              <thead><tr><th>Task</th><th>Bounty</th><th>Paid</th><th>Release transaction</th></tr></thead>
              <tbody>
                {stats.recentPayouts.map((payout) => (
                  <tr key={payout.id}>
                    <td>{proofs.has(payout.id) ? <a href={`/proof/${payout.id}`}>{payout.id}</a> : payout.id}</td>
                    <td>{usdg(payout.bountyUsdg)}</td>
                    <td>{day(payout.paidAt)}</td>
                    <td><a href={`${EXPLORER}/tx/${payout.releaseTx}`} target="_blank" rel="noreferrer">{payout.releaseTx.slice(0, 10)}…{payout.releaseTx.slice(-8)}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="stats__empty">No payouts yet. The first one will show here with its release transaction on Robinhood Chain.</p>
          )}
        </section>

        <section className="stats__group" aria-labelledby="stats-arbiter">
          <h2 id="stats-arbiter">Arbiter</h2>
          <div className="stats__arbiter">
            {arbiter ? (
              <>
                <span>Mode <b>{arbiter.mode}</b></span>
                <span>Signer <b>{arbiter.signer}</b></span>
                <span>{arbiter.mode === "SIMULATED" ? "Not running in an enclave yet" : "Intel TDX enclave, attestation verified"}</span>
              </>
            ) : (
              <span>Not reachable right now</span>
            )}
          </div>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

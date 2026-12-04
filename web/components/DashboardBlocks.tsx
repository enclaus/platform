// Dashboard blocks that do not depend on the signed-in wallet's own tasks: the market's paid record
// (counts and the latest release transactions) and the wallet's token-holder benefits.
import Link from "next/link";
import { Icon } from "./Icon";
import type { HolderStatus } from "@/lib/holder-status";
import { shortAddress, usdg } from "@/lib/task-view";
import { EXPLORER, type PayoutSummary, workerLabel } from "@/lib/workers";

const day = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);
const shortDay = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** Four counts, each from paid tasks only, so nothing in it is a promise. */
export function PayoutStrip({ summary }: { summary: PayoutSummary }) {
  return (
    <div className="stats">
      <div className="stat"><span>Paid tasks</span><b>{summary.paidTasks}</b><small>exploits the arbiter confirmed</small></div>
      <div className="stat"><span>Paid on proof</span><b>{summary.paidUsdg.toFixed(2)}</b><small>USDG released from escrow</small></div>
      <div className="stat"><span>Outside workers paid</span><b>{summary.outsideWorkers}</b><small><Link href="/app/workers">See every worker</Link></small></div>
      <div className="stat"><span>Last payout</span><b>{summary.lastPaidAt ? shortDay(summary.lastPaidAt) : "None"}</b><small>{summary.lastPaidAt ? `${new Date(summary.lastPaidAt * 1000).getUTCFullYear()}, UTC` : "no paid task yet"}</small></div>
    </div>
  );
}

/** The latest payouts, each with its release transaction on Robinhood Chain. */
export function RecentPayouts({ summary }: { summary: PayoutSummary }) {
  if (summary.recent.length === 0) return <p className="hint">No paid tasks yet.</p>;
  return (
    <div className="table-wrap">
      <table className="data data--static">
        <thead><tr><th>Task</th><th>Worker</th><th className="right">Bounty</th><th>Paid</th><th>Release</th></tr></thead>
        <tbody>
          {summary.recent.map((payout) => (
            <tr key={payout.id}>
              <td className="cell-title">
                <b><Link href={`/app/tasks/${payout.id}`}>{payout.public_summary}</Link></b>
                <span>Task {payout.id}</span>
              </td>
              <td className="cell-title">
                <b><a href={`${EXPLORER}/address/${payout.worker}`} target="_blank" rel="noreferrer">{shortAddress(payout.worker)}</a></b>
                <span>{workerLabel(payout.worker)}</span>
              </td>
              <td className="num right">{usdg(payout.bounty_usdg)}</td>
              <td className="num">{day(payout.updated_at)}</td>
              <td className="num">
                <a className="tx-link" href={`${EXPLORER}/tx/${payout.release_tx}`} target="_blank" rel="noreferrer">
                  {payout.release_tx.slice(0, 8)}…<Icon name="arrow-right" />
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const STATE_TEXT = { yes: "Eligible", no: "Not eligible", unknown: "Unknown", off: "Not on" } as const;
const STATE_CLASS = { yes: "status--pass", no: "status--fail", unknown: "status--wait", off: "status--wait" } as const;

/** The wallet's balance and, per holder benefit, whether it applies to this wallet now. */
export function HolderBlock({ status }: { status: HolderStatus }) {
  const anyMissing = status.benefits.some((benefit) => benefit.state === "no");
  return (
    <section className="block">
      <div className="block__head"><h2>Holder status</h2><Link className="eyebrow" href="/docs/token">Token</Link></div>
      <dl className="kv">
        <div><dt>This wallet holds</dt><dd>{status.balance === null ? "Not readable now" : `${status.balance} ${status.symbol}`}</dd></div>
      </dl>
      <ul className="benefits">
        {status.benefits.map((benefit) => (
          <li key={benefit.name}>
            <div>
              <Link href={benefit.href}>{benefit.name}</Link>
              <small>{benefit.detail}</small>
            </div>
            <span className={`status ${STATE_CLASS[benefit.state]}`}>{STATE_TEXT[benefit.state]}</span>
          </li>
        ))}
      </ul>
      <p className="hint">Only the balance of the signed-in wallet counts.</p>
      {anyMissing && status.buyUrl ? (
        <a className="button button--ink chamfer" style={{ width: "100%" }} href={status.buyUrl} target="_blank" rel="noreferrer">Get the token</a>
      ) : null}
    </section>
  );
}

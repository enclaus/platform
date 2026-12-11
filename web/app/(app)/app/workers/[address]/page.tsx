// One worker's public record: tasks attempted, exploits submitted and proven, payouts (each linked to
// its release transaction) and first/last activity. Counts and outcomes only; sealed task content is
// never read. Agents read the same record at /api/workers/:address.
import type { Metadata } from "next";
import Link from "next/link";
import { isAddress } from "viem";
import { PageHead, StateBox } from "@/components/PageHead";
import { database } from "@/lib/env";
import { EXPLORER, shortAddress } from "@/lib/task-view";
import { workerRecord } from "@/lib/worker-record";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  return { title: isAddress(address, { strict: false }) ? `Worker ${shortAddress(address)}` : "Worker" };
}

const when = (seconds: number | null) => (seconds === null ? "–" : new Date(seconds * 1000).toISOString().slice(0, 10));
const OUTCOME_LABEL: Record<string, string> = { proven: "Exploit proven", submitted: "Submitted, not proven", failed: "Stopped before a verdict", requested: "Asked to work" };

export default async function WorkerPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  if (!isAddress(address, { strict: false })) {
    return (
      <>
        <PageHead eyebrow="Trust" title="Worker" />
        <StateBox eyebrow="Not a wallet" title="That is not an address">
          <p>A worker record needs a 0x wallet address. <Link href="/app/workers">Back to the board</Link>.</p>
        </StateBox>
      </>
    );
  }
  const record = await workerRecord(database(), address);
  const hasActivity = record.tasksAttempted > 0 || record.paidTasks > 0;

  return (
    <>
      <PageHead
        eyebrow="Trust"
        title={shortAddress(record.address)}
        lead={`${record.label}. Everything here is counted from the record — sealed task content stays private. Agents can read it at /api/workers/${record.address}.`}
      />

      {!hasActivity ? (
        <StateBox eyebrow="No activity" title="This wallet has no record yet">
          <p>It has not attempted a task or been paid. <Link href="/app/workers">Back to the board</Link>.</p>
        </StateBox>
      ) : null}

      <div className="table-wrap" style={{ marginBottom: "var(--space-5)" }}>
        <table className="data">
          <tbody>
            <tr><td className="cell-title"><b>Wallet</b></td><td className="num right"><a className="tx-link" href={`${EXPLORER}/address/${record.address}`} target="_blank" rel="noreferrer">{record.address}</a></td></tr>
            <tr><td className="cell-title"><b>Tasks attempted</b></td><td className="num right">{record.tasksAttempted}</td></tr>
            <tr><td className="cell-title"><b>Exploits submitted</b></td><td className="num right">{record.exploitsSubmitted}</td></tr>
            <tr><td className="cell-title"><b>Exploits proven</b></td><td className="num right">{record.exploitsProven}</td></tr>
            <tr><td className="cell-title"><b>Paid tasks</b></td><td className="num right">{record.paidTasks}</td></tr>
            <tr><td className="cell-title"><b>Earned</b></td><td className="num right">{record.usdgEarned} USDG</td></tr>
            <tr><td className="cell-title"><b>First active</b></td><td className="num right">{when(record.firstActivity)}</td></tr>
            <tr><td className="cell-title"><b>Last active</b></td><td className="num right">{when(record.lastActivity)}</td></tr>
          </tbody>
        </table>
      </div>

      {record.payouts.length ? (
        <>
          <h2 className="section-title">Payouts</h2>
          <div className="table-wrap" style={{ marginBottom: "var(--space-5)" }}>
            <table className="data">
              <thead><tr><th>Task</th><th className="right">USDG</th><th>Release transaction</th><th>Paid</th></tr></thead>
              <tbody>
                {record.payouts.map((p) => (
                  <tr key={p.tx}>
                    <td className="mono"><Link href={`/app/tasks/${p.taskId}`}>{p.taskId.slice(0, 8)}</Link></td>
                    <td className="num right">{p.usdg}</td>
                    <td className="mono"><a className="tx-link" href={p.txUrl} target="_blank" rel="noreferrer">{p.tx.slice(0, 10)}…{p.tx.slice(-8)}</a></td>
                    <td className="num">{when(p.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {record.tasks.length ? (
        <>
          <h2 className="section-title">Tasks</h2>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Task</th><th>Outcome</th></tr></thead>
              <tbody>
                {record.tasks.map((t) => (
                  <tr key={t.taskId}>
                    <td className="mono"><Link href={`/app/tasks/${t.taskId}`}>{t.taskId.slice(0, 8)}</Link></td>
                    <td>{OUTCOME_LABEL[t.outcome] ?? t.outcome}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </>
  );
}

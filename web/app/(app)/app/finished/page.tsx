// Finished tasks: every task that has left the market, paid ones first, each with who took part and
// the transaction that settled it. Public: everything here is already on chain or on the task page.
import type { Metadata } from "next";
import Link from "next/link";
import { PageHead, StateBox } from "@/components/PageHead";
import { StatusBadge } from "@/components/StatusBadge";
import { Icon } from "@/components/Icon";
import type { TaskRow } from "@/lib/db";
import { database } from "@/lib/env";
import { EMPTY, participationByTask, participationText, withLegacy } from "@/lib/participants";
import { shortAddress, usdg } from "@/lib/task-view";
import { EXPLORER, workerLabel } from "@/lib/workers";

export const metadata: Metadata = { title: "Finished tasks" };
export const dynamic = "force-dynamic";

const FINISHED = ["paid", "refunded", "expired", "exhausted", "cancelled"] as const;
const LIMIT = 200;

const day = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

function TxLink({ hash }: { hash: string | null }) {
  if (!hash) return <span className="hint">None</span>;
  return (
    <a className="tx-link" href={`${EXPLORER}/tx/${hash}`} target="_blank" rel="noreferrer">
      {hash.slice(0, 8)}…<Icon name="arrow-right" />
    </a>
  );
}

function FinishedTable({ tasks, counts, paid }: { tasks: TaskRow[]; counts: Map<string, ReturnType<typeof withLegacy>>; paid: boolean }) {
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Task</th>
            <th>Result</th>
            <th>{paid ? "Paid to" : "Kind"}</th>
            <th className="right">Bounty</th>
            <th>Taking part</th>
            <th>Finished</th>
            <th>{paid ? "Release" : "Refund"}</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <tr key={task.id}>
              <td className="cell-title"><b><Link href={`/app/tasks/${task.id}`}>{task.public_summary}</Link></b><span>Task {task.id}</span></td>
              <td><StatusBadge state={task.state} kind={task.kind} /></td>
              {paid && task.worker ? (
                <td className="cell-title">
                  <b><a href={`${EXPLORER}/address/${task.worker}`} target="_blank" rel="noreferrer">{shortAddress(task.worker)}</a></b>
                  <span>{workerLabel(task.worker)}</span>
                </td>
              ) : (
                <td>{task.kind === "contest" ? "Open contest" : "Exploit check"}</td>
              )}
              <td className="num right">{usdg(task.bounty_usdg)}</td>
              <td>{participationText(task.kind, counts.get(task.id) ?? EMPTY)}</td>
              <td className="num">{day(task.updated_at)}</td>
              <td className="num"><TxLink hash={paid ? task.release_tx : task.refund_tx} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function FinishedPage() {
  const db = database();
  const placeholders = FINISHED.map(() => "?").join(", ");
  const [tasks, rawCounts] = await Promise.all([
    db.prepare(`SELECT * FROM tasks WHERE state IN (${placeholders}) ORDER BY updated_at DESC LIMIT ?`).bind(...FINISHED, LIMIT).all<TaskRow>(),
    participationByTask(db),
  ]);
  const counts = new Map(tasks.results.map((task) => [task.id, withLegacy(task, rawCounts.get(task.id) ?? EMPTY)]));
  const paid = tasks.results.filter((task) => task.state === "paid");
  const closed = tasks.results.filter((task) => task.state !== "paid");

  return (
    <>
      <PageHead
        eyebrow="Worker"
        title="Finished tasks"
        lead="Tasks that have left the market: paid on a confirmed exploit, refunded, ended without a winner or cancelled. Each links to its task page with the signed verdicts and the transactions on Robinhood Chain."
      />
      {tasks.results.length === 0 ? (
        <StateBox eyebrow="Nothing finished yet" title="No finished tasks">
          <p>Tasks appear here once they are paid, refunded, expired or cancelled.</p>
        </StateBox>
      ) : (
        <>
          <div className="section-title" style={{ marginTop: 0 }}><h2>Paid</h2><span>{paid.length} {paid.length === 1 ? "task" : "tasks"}</span></div>
          {paid.length ? <FinishedTable tasks={paid} counts={counts} paid /> : <p className="hint">No paid tasks yet.</p>}
          <div className="section-title"><h2>Closed without a payout</h2><span>{closed.length} {closed.length === 1 ? "task" : "tasks"}</span></div>
          {closed.length ? <FinishedTable tasks={closed} counts={counts} paid={false} /> : <p className="hint">None.</p>}
          <p className="hint">
            Taking part counts the wallets that entered a contest or asked for a task, and the submissions the arbiter checked.
            Tasks finished before 4 December 2026 count checked submissions only.
          </p>
        </>
      )}
    </>
  );
}

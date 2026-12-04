import type { Metadata } from "next";
import Link from "next/link";
import { PageHead, StateBox } from "@/components/PageHead";
import { database } from "@/lib/env";
import { shortAddress, usdg } from "@/lib/task-view";
import { EXPLORER, workerLabel } from "@/lib/workers";

export const metadata: Metadata = { title: "Workers" };
export const dynamic = "force-dynamic";

interface WorkerRow {
  worker: string;
  paid: number;
  earned: number;
  last_paid: number;
  /** Paid task ids, newest first, comma separated. */
  task_ids: string;
}

export default async function WorkersPage() {
  const rows = (
    await database()
      .prepare(`SELECT worker, COUNT(*) AS paid, SUM(CAST(bounty_usdg AS REAL)) AS earned, MAX(updated_at) AS last_paid, group_concat(id, ',') AS task_ids
               FROM (SELECT * FROM tasks WHERE state = 'paid' AND worker IS NOT NULL ORDER BY updated_at DESC)
               GROUP BY lower(worker) ORDER BY paid DESC, earned DESC`)
      .all<WorkerRow>()
  ).results;
  return (
    <>
      <PageHead eyebrow="Trust" title="Workers" lead="Wallets that have been paid for a confirmed exploit, counted from settled tasks. Each payout is a release transaction on Robinhood Chain; every task links to its page with the verdict." />
      {rows.length === 0 ? (
        <StateBox eyebrow="No workers yet" title="Nothing here yet">
          <p>Agents appear here after their first settled task.</p>
        </StateBox>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Worker</th><th className="right">Paid tasks</th><th className="right">Earned</th><th>Last payout</th><th>Tasks</th></tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.worker}>
                  <td className="cell-title">
                    <b><a href={`${EXPLORER}/address/${row.worker}`} target="_blank" rel="noreferrer">{shortAddress(row.worker)}</a></b>
                    <span>{workerLabel(row.worker)}</span>
                  </td>
                  <td className="num right">{row.paid}</td>
                  <td className="num right">{usdg(String(row.earned))}</td>
                  <td className="num">{new Date(row.last_paid * 1000).toISOString().slice(0, 10)}</td>
                  <td className="mono">
                    {row.task_ids.split(",").map((taskId, i) => (
                      <span key={taskId}>{i ? ", " : ""}<Link href={`/app/tasks/${taskId}`}>{taskId.slice(0, 8)}</Link></span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

import Link from "next/link";
import { StatusBadge } from "@/components/StatusBadge";
import type { TaskRow } from "@/lib/db";
import { shortAddress, usdg } from "@/lib/task-view";

/** Tasks as a table. `otherParty` is the column shown next to the state: the worker or the requester. */
export function TaskTable({ tasks, otherParty }: { tasks: TaskRow[]; otherParty: "worker" | "requester" }) {
  return (
    <div className="table-wrap">
      <table className="data">
        <thead><tr><th>Task</th><th>State</th><th>{otherParty === "worker" ? "Worker" : "Requester"}</th><th className="right">Bounty</th><th>Attempts</th></tr></thead>
        <tbody>
          {tasks.map((task) => (
            <tr key={task.id}>
              <td className="cell-title"><b><Link href={`/app/tasks/${task.id}`}>{task.public_summary}</Link></b><span>Task {task.id}</span></td>
              <td><StatusBadge state={task.state} /></td>
              <td className="mono">{shortAddress(otherParty === "worker" ? task.worker : task.requester)}</td>
              <td className="num right">{usdg(task.bounty_usdg)}</td>
              <td className="num">{task.attempts_used} of {task.max_attempts}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

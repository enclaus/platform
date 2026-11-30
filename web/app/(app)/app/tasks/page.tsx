import type { Metadata } from "next";
import Link from "next/link";
import type { TaskState } from "@enclaus/core";
import { PageHead, StateBox } from "@/components/PageHead";
import { TaskTable } from "@/components/TaskTable";
import { type TaskRow, tasksForWorker, tasksOf } from "@/lib/db";
import { database } from "@/lib/env";
import { currentWallet } from "@/lib/session";

export const metadata: Metadata = { title: "My tasks" };
export const dynamic = "force-dynamic";

const FILTERS: { key: string; label: string; states: TaskState[] | null }[] = [
  { key: "all", label: "All", states: null },
  { key: "active", label: "Active", states: ["open", "requested", "working", "checking"] },
  { key: "paid", label: "Paid", states: ["paid"] },
  { key: "closed", label: "Closed", states: ["exhausted", "refunded", "cancelled"] },
];

export default async function TasksPage({ searchParams }: { searchParams: Promise<{ f?: string }> }) {
  const wallet = await currentWallet();
  const head = <PageHead eyebrow="Requester and worker" title="My tasks" right={<Link className="button button--blue button--small chamfer" href="/app/post">Post a task</Link>} />;
  if (!wallet) {
    return (
      <>
        {head}
        <StateBox eyebrow="Signed out" title="Sign in to see your tasks"><p>Your tasks are tied to your wallet. Use the sign-in button in the sidebar.</p></StateBox>
      </>
    );
  }
  const { f = "all" } = await searchParams;
  const filter = FILTERS.find((item) => item.key === f) ?? FILTERS[0];
  const keep = (task: TaskRow) => filter.states === null || filter.states.includes(task.state);
  const db = database();
  const posted = (await tasksOf(db, wallet)).filter(keep);
  const working = (await tasksForWorker(db, wallet)).filter(keep);
  return (
    <>
      {head}
      <div className="toolbar" role="group" aria-label="Filter">
        {FILTERS.map((item) => (
          <Link key={item.key} className="filter" href={item.key === "all" ? "/app/tasks" : `/app/tasks?f=${item.key}`} aria-current={item.key === filter.key ? "page" : undefined}>{item.label}</Link>
        ))}
      </div>
      <div className="section-title"><h2>Posted by you</h2><span>{posted.length}</span></div>
      {posted.length ? <TaskTable tasks={posted} otherParty="worker" /> : (
        <StateBox eyebrow="No tasks" title={filter.key === "all" ? "Nothing sealed yet" : "None with this filter"}>
          <p>Post a task: a contract you control and what &quot;broken&quot; means.</p>
          <Link className="button button--blue chamfer" href="/app/post">Post a sealed task</Link>
        </StateBox>
      )}
      <div className="section-title"><h2>Working on</h2><span>{working.length}</span></div>
      {working.length ? <TaskTable tasks={working} otherParty="requester" /> : (
        <StateBox eyebrow="No work" title="You have not requested a task"><Link className="button button--ink chamfer" href="/app/work">See open work</Link></StateBox>
      )}
    </>
  );
}

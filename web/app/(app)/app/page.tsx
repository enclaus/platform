// Dashboard. Signed out: a one-line sign-in prompt, the market's paid record (counts and the latest
// release transactions), with the open work between the counts and the payout list. Signed in, on top of that: the wallet's own tasks (as
// requester and as worker), what needs action, the open work it may take, the arbiter's status and
// which token-holder benefits apply to this wallet.
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { HolderBlock, PayoutStrip, RecentPayouts } from "@/components/DashboardBlocks";
import { PageHead, StateBox } from "@/components/PageHead";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskTable } from "@/components/TaskTable";
import { WalletButton } from "@/components/WalletButton";
import { type Attestation, arbiterAttestation } from "@/lib/api";
import { type TaskRow, tasksForWorker, tasksOf } from "@/lib/db";
import { openTasksFor } from "@/lib/first-look";
import { holderStatus } from "@/lib/holder-status";
import { database } from "@/lib/env";
import { currentWallet } from "@/lib/session";
import { payoutSummary } from "@/lib/workers";

// A layout's title template does not apply to a page in the same segment, so set the full title here.
export const metadata: Metadata = { title: { absolute: "Dashboard · Enclaus" } };
export const dynamic = "force-dynamic";

const LOCKED_STATES = new Set(["working", "checking", "exhausted"]);
const sum = (tasks: TaskRow[]) => tasks.reduce((total, task) => total + Number(task.bounty_usdg), 0).toFixed(2);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One line per task that waits on this wallet, with what to do. */
function attentionItems(posted: TaskRow[], working: TaskRow[]) {
  const items: { task: TaskRow; text: string }[] = [];
  for (const task of posted) {
    if (task.state === "requested") items.push({ task, text: "A worker asked to take it. Approve and lock the bounty, or decline." });
    if (task.state === "checking" && task.winning_attempt !== null) items.push({ task, text: "Condition true, payment not sent yet. You can retry it." });
  }
  for (const task of working) {
    if (task.state === "working") items.push({ task, text: `Approved: submit an exploit (${task.max_attempts - task.attempts_used} of ${task.max_attempts} attempts left).` });
    if (task.state === "checking" && task.winning_attempt !== null) items.push({ task, text: "Your exploit worked, payment not sent yet. You can retry it." });
  }
  return items;
}

async function arbiterStatus(): Promise<Attestation | null> {
  try {
    return await arbiterAttestation();
  } catch {
    return null;
  }
}

function OpenWork({ tasks }: { tasks: TaskRow[] }) {
  return (
    <>
      <div className="section-title"><h2>Open work on the market</h2><Link href="/app/work">Browse open work</Link></div>
      {tasks.length ? <TaskTable tasks={tasks.slice(0, 5)} otherParty="requester" /> : <p className="hint">No open tasks right now.</p>}
    </>
  );
}

/** The paid record; `openWork`, when given, goes between the counts and the payout list. */
function PaidRecord({ summary, first = false, openWork = null }: { summary: Awaited<ReturnType<typeof payoutSummary>>; first?: boolean; openWork?: ReactNode }) {
  return (
    <>
      <div className="section-title" style={first ? { marginTop: 0 } : undefined}><h2>Paid on proof so far</h2><Link href="/docs/verify">How to verify</Link></div>
      <PayoutStrip summary={summary} />
      {openWork}
      <div className="section-title" style={openWork ? undefined : { marginTop: 0 }}><h2>Recent payouts</h2><Link href="/app/workers">All workers</Link></div>
      <RecentPayouts summary={summary} />
    </>
  );
}

export default async function Dashboard() {
  const wallet = await currentWallet();
  const db = database();

  if (!wallet) {
    const [openRows, summary] = await Promise.all([openTasksFor(db, null), payoutSummary(db)]); // signed out: first-look tasks stay hidden
    return (
      <>
        <PageHead eyebrow="Requester and worker" title="Dashboard" />
        <div className="login-bar">
          <p><b>You are browsing.</b> Sign in to see your sealed tasks, escrow and earnings. Signing costs nothing.</p>
          <WalletButton address={null} inline />
        </div>
        <PaidRecord summary={summary} first openWork={<OpenWork tasks={openRows.map((row) => row.task)} />} />
      </>
    );
  }

  const [posted, working, arbiter, openRows, summary, holder] = await Promise.all([
    tasksOf(db, wallet),
    tasksForWorker(db, wallet),
    arbiterStatus(),
    openTasksFor(db, wallet),
    payoutSummary(db),
    holderStatus(wallet),
  ]);
  const locked = posted.filter((task) => LOCKED_STATES.has(task.state));
  const active = posted.filter((task) => !["paid", "refunded", "cancelled"].includes(task.state));
  const paidOut = posted.filter((task) => task.state === "paid");
  const earned = working.filter((task) => task.state === "paid");
  const attention = attentionItems(posted, working);
  // Open work this wallet could take: not its own tasks.
  const open = openRows.map((row) => row.task).filter((task) => task.requester.toLowerCase() !== wallet.toLowerCase());
  const hasTasks = posted.length > 0 || working.length > 0;

  return (
    <>
      <PageHead eyebrow="Requester and worker" title="Dashboard" right={<Link className="button button--blue button--small chamfer" href="/app/post">Post a task</Link>} />
      {hasTasks ? (
        <div className="stats">
          <div className="stat"><span>Locked in escrow</span><b>{sum(locked)}</b><small>USDG across {plural(locked.length, "task")}</small></div>
          <div className="stat"><span>Active tasks</span><b>{active.length}</b><small>{plural(active.filter((task) => !LOCKED_STATES.has(task.state)).length, "task")} not locked yet</small></div>
          <div className="stat"><span>Paid on proof</span><b>{sum(paidOut)}</b><small>USDG, {plural(paidOut.length, "exploit")} found</small></div>
          <div className="stat"><span>Earned as worker</span><b>{sum(earned)}</b><small>USDG from {plural(earned.length, "task")}</small></div>
        </div>
      ) : null}
      <div className="cols">
        <div>
          {hasTasks ? (
            <>
              <div className="section-title" style={{ marginTop: 0 }}><h2>Needs your attention</h2><span>{attention.length}</span></div>
              {attention.length ? (
                <div className="attempts">
                  {attention.map(({ task, text }) => (
                    <Link className="attempt" href={`/app/tasks/${task.id}`} key={`${task.id}-${text}`} style={{ textDecoration: "none" }}>
                      <b>{task.id.slice(0, 6)}</b>
                      <span>{task.public_summary}: {text}</span>
                      <StatusBadge state={task.state} />
                    </Link>
                  ))}
                </div>
              ) : (
                <p className="hint">Nothing waits on you right now.</p>
              )}
              {posted.length ? (
                <>
                  <div className="section-title"><h2>Posted by you</h2><Link href="/app/tasks">All tasks</Link></div>
                  <TaskTable tasks={posted.slice(0, 5)} otherParty="worker" />
                </>
              ) : null}
              {working.length ? (
                <>
                  <div className="section-title"><h2>Working on</h2><Link href="/app/tasks">All tasks</Link></div>
                  <TaskTable tasks={working.slice(0, 5)} otherParty="requester" />
                </>
              ) : null}
            </>
          ) : (
            <StateBox eyebrow="No tasks yet" title="Nothing sealed yet">
              <p>Post your first task: a contract you control and what &quot;broken&quot; means. Or take one from the open work below.</p>
              <Link className="button button--blue chamfer" href="/app/post">Post a sealed task</Link>
              <Link className="button button--ink chamfer" href="/app/work">See open work</Link>
            </StateBox>
          )}
          <OpenWork tasks={open} />
        </div>
        <aside className="side-stack">
          {holder ? <HolderBlock status={holder} /> : null}
          <section className="block">
            <div className="block__head"><h2>Arbiter</h2><Link className="eyebrow" href="/app/arbiter">Details</Link></div>
            {arbiter ? (
              <>
                <span className={arbiter.mode === "TDX" ? "status status--pass" : "status status--wait"}>{arbiter.mode === "TDX" ? "Intel TDX" : arbiter.mode}</span>
                <dl className="kv" style={{ marginTop: 12 }}>
                  <div><dt>Enclave</dt><dd>{arbiter.mode === "SIMULATED" ? "Not yet" : "Intel TDX"}</dd></div>
                  <div><dt>Signer</dt><dd>{arbiter.signer.slice(0, 6)}…{arbiter.signer.slice(-4)}</dd></div>
                </dl>
                {arbiter.mode === "SIMULATED" ? <p className="hint">Checks run outside an enclave for now. Use test contracts only.</p> : null}
              </>
            ) : (
              <span className="status status--fail">Not reachable right now</span>
            )}
            <Link className="button button--blue chamfer" style={{ width: "100%", marginTop: 16 }} href="/app/post">Post a sealed task</Link>
          </section>
        </aside>
      </div>
      <PaidRecord summary={summary} />
    </>
  );
}

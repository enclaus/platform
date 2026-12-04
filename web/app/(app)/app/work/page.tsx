import type { Metadata } from "next";
import Link from "next/link";
import { PageHead, StateBox } from "@/components/PageHead";
import { database } from "@/lib/env";
import { openTasksFor, utcClock } from "@/lib/first-look";
import { currentWallet } from "@/lib/session";
import { deadlineText, usdg } from "@/lib/task-view";

export const metadata: Metadata = { title: "Open work" };
export const dynamic = "force-dynamic";

export default async function WorkPage() {
  const rows = await openTasksFor(database(), await currentWallet());
  return (
    <>
      <PageHead eyebrow="Worker" title="Open work" lead="Tasks waiting for a worker. Open contests show their code to everyone and need no request. Other tasks show the public line only; the code is sealed to you when the requester approves you." />
      {rows.length === 0 ? (
        <StateBox eyebrow="No open work" title="Nothing waiting right now">
          <p>New tasks appear here as soon as a requester publishes one. Earlier tasks and their payouts are in <Link href="/app/finished">Finished tasks</Link>.</p>
        </StateBox>
      ) : (
        <div className="cards">
          {rows.map(({ task, firstLookUntil }) => (
            <article className="card" key={task.id}>
              <div className="card__top">
                <span className={task.kind === "contest" ? "tag tag--ours" : "tag"}>{task.kind === "contest" ? "Open contest" : "Exploit check"}</span>
                {firstLookUntil ? <span className="status status--info">First look until {utcClock(firstLookUntil)}</span> : <span className="eyebrow">{usdg(task.bounty_usdg)}</span>}
              </div>
              <h3 className="display">{task.public_summary}</h3>
              <dl className="kv">
                <div><dt>Bounty</dt><dd>{usdg(task.bounty_usdg)}</dd></div>
                {task.kind === "contest" ? (
                  <>
                    <div><dt>Who can enter</dt><dd>Any wallet</dd></div>
                    <div><dt>Open for</dt><dd>{deadlineText(task.deadline_hours)}</dd></div>
                  </>
                ) : (
                  <>
                    <div><dt>Attempts</dt><dd>{task.max_attempts}</dd></div>
                    <div><dt>Deadline after lock</dt><dd>{deadlineText(task.deadline_hours)}</dd></div>
                  </>
                )}
                <div><dt>Chain</dt><dd>Robinhood Chain</dd></div>
              </dl>
              <Link className="button button--blue chamfer" href={`/app/tasks/${task.id}`}>{task.kind === "contest" ? "View and enter" : "View and request"}</Link>
            </article>
          ))}
        </div>
      )}
      <div className="section-title"><h2>How taking a task works</h2></div>
      <div className="attempts">
        <div className="attempt"><b>01</b><span>Request the task. The requester sees your wallet and approves you by locking the bounty in escrow for you.</span><span /></div>
        <div className="attempt"><b>02</b><span>The terms are sealed to your key. Submit an Exploit contract that makes the condition true; you have a fixed number of attempts.</span><span /></div>
        <div className="attempt"><b>03</b><span>Condition true: the arbiter signs, attests on chain and the escrow pays your wallet.</span><span /></div>
      </div>
    </>
  );
}

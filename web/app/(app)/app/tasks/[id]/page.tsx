// One task: public lifecycle and attempts (server), plus the actions for whoever is looking (client).
import type { Metadata } from "next";
import Link from "next/link";
import { PageHead, StateBox } from "@/components/PageHead";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskActions } from "@/components/TaskActions";
import { RetestPanel } from "@/components/RetestPanel";
import { ContestActions } from "@/components/ContestActions";
import type { TaskTerms } from "@enclaus/core";
import { contestBountyHeld } from "@/lib/contest";
import { TaskLiveRefresh } from "@/components/TaskLiveRefresh";
import { isWallet, publicTask } from "@/lib/api";
import { type TaskRow, getTask } from "@/lib/db";
import { database } from "@/lib/env";
import { firstLookEnds, firstLookRules, firstLookViewer, heldBackFrom, utcClock } from "@/lib/first-look";
import { participationOf, participationText, withLegacy } from "@/lib/participants";
import { proofEligible } from "@/lib/proof";
import { retestWindowEnds } from "@/lib/retest-rules";
import { retestRows, retestView } from "@/lib/retests";
import { currentWallet } from "@/lib/session";
import { tokenBuyUrl } from "@/lib/token";
import { topupEnabled } from "@/lib/topup";
import { EXPLORER, HOLD_HOURS, deadlineText, shortAddress, termsText, usdg } from "@/lib/task-view";

export const metadata: Metadata = { title: "Task" };
export const dynamic = "force-dynamic";

interface AttemptRow {
  attempt: number;
  worker: string;
  outcome: string | null;
  created_at: number;
}

const when = (seconds: number | null) => (seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "");

const OUTCOME_TEXT: Record<string, string> = {
  "condition-true": "Condition true: the exploit works",
  "condition-false": "Condition false: no break",
  "invalid-exploit": "Exploit did not compile or has no Exploit contract",
  "invalid-task": "The task itself is broken (target or starting condition)",
  "inconsistent": "The two runs disagreed",
};

function lifecycle(task: TaskRow, attempts: AttemptRow[]) {
  const locked = task.agreement_id !== null;
  const won = attempts.find((a) => a.outcome === "condition-true");
  const reached =
    { draft: 0, open: 1, requested: 1, cancelled: 1, working: 2, exhausted: 2, checking: won ? 3 : 2, paid: 4, refunded: 4, won: 3, paying: 3, expired: 1 }[task.state];
  const steps: [string, React.ReactNode, string][] = [
    ["Sealed", <>Commitment <code>{task.commitment.slice(0, 18)}…</code></>, when(task.created_at)],
    ["Worker approved", task.worker ? `${shortAddress(task.worker)}${locked ? "" : " asked to take it"}` : "Waiting for a worker to ask", ""],
    ["Locked", locked ? <>{usdg(task.bounty_usdg)} in escrow agreement #{task.agreement_id}</> : "Locked when the requester approves a worker", ""],
    ["Checked", won ? `Attempt ${won.attempt}: condition true` : `${task.attempts_used} of ${task.max_attempts} attempts used`, won ? when(won.created_at) : ""],
    [task.state === "refunded" ? "Refunded" : "Paid", task.state === "paid" ? `${usdg(task.bounty_usdg)} released to ${shortAddress(task.worker)}` : task.state === "refunded" ? "Returned to the requester" : "Pays on a true condition only", task.state === "paid" ? when(task.updated_at) : ""],
  ];
  const cls = (i: number) => {
    if (task.state === "paid" && i === 4) return "is-pass";
    if ((task.state === "refunded" && i === 4) || (task.state === "cancelled" && i === 1) || (task.state === "exhausted" && i === 3)) return "is-fail";
    if (i < reached + (task.state === "paid" ? 1 : 0)) return "is-done";
    if (i === reached) return "is-now";
    return "is-todo";
  };
  return steps.map(([name, text, time], i) => ({ name, text, time, cls: cls(i) }));
}

/** Open contest: published, open to every wallet, won, locked for the winner, paid. */
function contestLifecycle(task: TaskRow, attempts: AttemptRow[]) {
  const won = attempts.find((a) => a.outcome === "condition-true");
  const reached = { draft: 0, open: 1, checking: 1, cancelled: 1, expired: 1, won: 2, paying: 3, paid: 4 }[task.state as string] ?? 1;
  const steps: [string, React.ReactNode, string][] = [
    ["Published", <>Commitment <code>{task.commitment.slice(0, 18)}…</code>, terms public below</>, when(task.created_at)],
    [task.holder_min ? "Open to token holders" : "Open to every wallet", task.state === "expired" ? "Ended without a winner" : `${attempts.length} ${attempts.length === 1 ? "entry" : "entries"} so far, no request needed`, ""],
    ["Won", won ? `${shortAddress(won.worker)}, entry ${won.attempt}: condition true` : "The first condition-true verdict wins", won ? when(won.created_at) : ""],
    ["Locked for the winner", task.agreement_id ? <>{usdg(task.bounty_usdg)} in escrow agreement #{task.agreement_id}, payee the winner</> : "The bounty is locked for the winner's wallet after the win", ""],
    ["Paid", task.state === "paid" ? `${usdg(task.bounty_usdg)} released to ${shortAddress(task.worker)}` : "The arbiter releases only to the wallet its verdict names", task.state === "paid" ? when(task.updated_at) : ""],
  ];
  const cls = (i: number) => {
    if (task.state === "paid" && i === 4) return "is-pass";
    if ((task.state === "cancelled" || task.state === "expired") && i === 1) return "is-fail";
    if (i < reached + (task.state === "paid" ? 1 : 0)) return "is-done";
    if (i === reached) return "is-now";
    return "is-todo";
  };
  return steps.map(([name, text, time], i) => ({ name, text, time, cls: cls(i) }));
}

export default async function TaskPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ just?: string }> }) {
  const { id } = await params;
  const { just } = await searchParams;
  const db = database();
  const task = /^[0-9a-f]{16}$/.test(id) ? await getTask(db, id) : null;
  if (!task) {
    return (
      <StateBox eyebrow="Not found" title="No task with this id">
        <p>Check the link, or find it in your task list.</p>
        <Link className="button button--ink chamfer" href="/app/tasks">My tasks</Link>
      </StateBox>
    );
  }
  const wallet = await currentWallet();
  const role = wallet && isWallet(task.requester, wallet) ? "requester" : wallet && isWallet(task.worker, wallet) ? "worker" : "viewer";
  const attempts = (await db.prepare("SELECT attempt, worker, outcome, created_at FROM attempts WHERE task_id = ? ORDER BY attempt").bind(id).all<AttemptRow>()).results;
  const contest = task.kind === "contest";
  const participation = withLegacy(task, await participationOf(db, id));
  const steps = contest ? contestLifecycle(task, attempts) : lifecycle(task, attempts);
  const publicTerms = contest && task.public_terms ? (JSON.parse(task.public_terms) as TaskTerms) : null;
  const held = contest && ["open", "checking", "won"].includes(task.state) ? await contestBountyHeld(task.requester) : null;
  const handsOver = !contest && task.deliver_exploit === 1;
  const retests = handsOver && task.state === "paid" && role === "requester" ? (await retestRows(db, id)).map(retestView) : null;
  // First look: holders (and the requester) can ask now; everyone else sees when it opens.
  const rules = firstLookRules();
  const now = Math.floor(Date.now() / 1000);
  const ends = firstLookEnds(task, rules);
  const firstLook = ends !== null && ends > now && role === "viewer"
    ? { until: utcClock(ends), heldBack: heldBackFrom(task, rules, await firstLookViewer(wallet, rules, [task], now), now) }
    : null;

  return (
    <>
      <TaskLiveRefresh id={task.id} state={task.state} updatedAt={task.updated_at} />
      {just === "posted" ? <div className="proof-ok" style={{ marginBottom: 24 }}><span className="status status--pass">Published</span>Sealed in your browser. Workers can now ask to take it; nothing is locked yet.</div> : null}
      <PageHead
        eyebrow={`Task ${task.id}`}
        title={task.public_summary}
        lead={contest
          ? `Open contest · Robinhood Chain · ${usdg(task.bounty_usdg)} · open until ${when(task.created_at + task.deadline_hours * 3600)} UTC${task.holder_min ? ` · holders only (at least ${task.holder_min} tokens held for ${HOLD_HOURS} hours)` : ""}`
          : `Exploit check · Robinhood Chain · ${usdg(task.bounty_usdg)} · deadline ${deadlineText(task.deadline_hours)} after lock`}
        right={<StatusBadge state={task.state} kind={task.kind} />}
      />
      <div className="cols">
        <div>
          <section className="block">
            <div className="block__head"><h2>Lifecycle</h2><span>Money moves only on chain</span></div>
            <ol className="timeline">
              {steps.map((step, i) => (
                <li className={`tl ${step.cls}`} key={step.name}>
                  <span className="tl__node">0{i + 1}</span>
                  <div><h3>{step.name}</h3><p>{step.text}</p></div>
                  <time>{step.time}</time>
                </li>
              ))}
            </ol>
          </section>
          {publicTerms ? (
            <section className="block">
              <div className="block__head"><h2>The contract and condition</h2><span>Public for this contest</span></div>
              {held ? (
                <p className="hint">
                  Bounty held in the requester wallet <a className="tx-link" href={`${EXPLORER}/address/${task.requester}`} target="_blank" rel="noreferrer">{shortAddress(task.requester)}</a>
                  {held.balance !== null ? `, which holds ${usdg(held.balance)} right now` : ""}. It is locked for the winner right after a win.
                </p>
              ) : null}
              <pre className="sealed-view">{termsText({ condition: publicTerms.condition, target: publicTerms.target })}</pre>
            </section>
          ) : null}
          <div className="section-title"><h2>{contest ? "Entries" : "Attempts"}</h2><span>{contest ? `${attempts.length} so far` : `${task.attempts_used} of ${task.max_attempts}`}</span></div>
          <p className="hint">Taking part: {participationText(task.kind, participation)}.</p>
          {attempts.length ? (
            <div className="attempts">
              {attempts.map((a) => (
                <div className="attempt" key={a.attempt}>
                  <b>{String(a.attempt).padStart(2, "0")}</b>
                  <span>{contest ? `${shortAddress(a.worker)}: ` : ""}{OUTCOME_TEXT[a.outcome ?? ""] ?? "Checking"}</span>
                  <span className={`status ${a.outcome === "condition-true" ? "status--pass" : "status--info"}`}>{when(a.created_at)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="hint">{contest ? "No entries yet." : "No attempts yet."}</p>
          )}
          {task.lock_tx || task.release_tx || task.refund_tx ? (
            <>
              <div className="section-title"><h2>On chain</h2></div>
              <dl className="kv block">
                {task.lock_tx ? <div><dt>Lock</dt><dd><a className="tx-link" href={`${EXPLORER}/tx/${task.lock_tx}`} target="_blank" rel="noreferrer">{task.lock_tx}</a></dd></div> : null}
                {task.refund_tx ? <div><dt>Refund</dt><dd><a className="tx-link" href={`${EXPLORER}/tx/${task.refund_tx}`} target="_blank" rel="noreferrer">{task.refund_tx}</a></dd></div> : null}
                {task.release_tx ? <div><dt>Release</dt><dd><a className="tx-link" href={`${EXPLORER}/tx/${task.release_tx}`} target="_blank" rel="noreferrer">{task.release_tx}</a></dd></div> : null}
                {proofEligible(task) ? <div><dt>Public proof</dt><dd><a className="tx-link" href={`/proof/${task.id}`}>Every step, no wallet needed</a></dd></div> : null}
              </dl>
            </>
          ) : null}
        </div>
        <aside>
          {contest ? (
            <ContestActions task={publicTask(task)} isRequester={role === "requester"} wallet={wallet} buyUrl={tokenBuyUrl()} />
          ) : (
            <TaskActions task={publicTask(task)} role={role} wallet={wallet} paymentPending={task.state === "checking" && task.winning_attempt !== null} firstLook={firstLook} topup={topupEnabled()} />
          )}
          {retests && wallet && task.winning_attempt !== null ? (
            <RetestPanel taskId={task.id} attempt={task.winning_attempt} wallet={wallet} until={retestWindowEnds(task.updated_at)} open={now < retestWindowEnds(task.updated_at)} retests={retests} />
          ) : null}
        </aside>
      </div>
    </>
  );
}

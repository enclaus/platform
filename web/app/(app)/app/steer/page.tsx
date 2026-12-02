import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { SteerVote } from "@/components/SteerVote";
import { database } from "@/lib/env";
import { currentWallet } from "@/lib/session";
import { steerState } from "@/lib/steer";

export const metadata: Metadata = { title: "Steer Kestrel" };
export const dynamic = "force-dynamic";

const STATUS_TEXT: Record<string, string> = { queued: "Queued: we build it next", building: "Being built", learned: "Learned" };

/** Holder benefit III: the weekly vote on the next bug class Kestrel learns, and past results. */
export default async function SteerPage() {
  const wallet = await currentWallet();
  const state = await steerState(database(), wallet);
  return (
    <>
      <PageHead
        eyebrow="Token"
        title="Steer Kestrel"
        lead="Each week holders vote on the next bug class Kestrel learns to break. One token is one vote, counted at your balance when the vote closes. The vote is on what Kestrel learns, never on a live contract."
      />
      <SteerVote state={state} signedIn={wallet !== null} />

      <section className="block">
        <div className="block__head"><h2>Past votes</h2><span>Counted at the last block before Monday 00:00 UTC</span></div>
        {state.results.length === 0 ? (
          <p className="hint">No vote has closed yet.</p>
        ) : (
          state.results.map((result) => (
            <dl className="kv" key={result.week}>
              <div><dt>Week of {result.week}</dt><dd>{result.winner ? result.winner.title : "No winner (no votes with tokens)"}</dd></div>
              {result.winner ? <div><dt>Status</dt><dd>{STATUS_TEXT[result.winner.status] ?? result.winner.status}{result.winner.note ? `. ${result.winner.note}` : ""}</dd></div> : null}
              {result.block !== null ? <div><dt>Counted at block</dt><dd>{result.block}</dd></div> : null}
              {result.tallies.map((tally) => (
                <div key={tally.id}><dt>{tally.title}</dt><dd>{tally.votes} votes from {tally.voters} {tally.voters === 1 ? "wallet" : "wallets"}</dd></div>
              ))}
            </dl>
          ))
        )}
      </section>

      <section className="block">
        <div className="block__head"><h2>How it works</h2></div>
        <p className="hint">
          Vote any time during the week (Monday to Monday, UTC) and change your vote until it closes. After the close we read every voter&apos;s balance at the last block before Monday 00:00 UTC, so tokens moved to another wallet to vote twice count once. The winner leaves the ballot and we build it: a new search for Kestrel, test contracts and a benchmark run. That takes time, so its status shows here, and we post the result on X. <a href="/docs/token">Token docs</a>
        </p>
      </section>
    </>
  );
}

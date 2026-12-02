"use client";
// This week's Kestrel vote: pick one bug class and send it to POST /api/steer. Signed-in holders only; the
// vote can be changed until the week closes. Weights are decided at close, so no live percentages here.
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { SteerState } from "@/lib/steer";

export function SteerVote({ state, signedIn }: { state: SteerState; signedIn: boolean }) {
  const router = useRouter();
  const [choice, setChoice] = useState<string | null>(state.yourVote);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!choice) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/steer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ choice }) });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      setNotice("Vote saved. You can change it until the vote closes.");
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const open = state.on && state.week !== null;
  return (
    <form className="block" onSubmit={submit}>
      <div className="block__head"><h2>This week&apos;s ballot</h2><span>{open ? `Closes ${state.week!.closes}` : "Not open yet"}</span></div>
      <div className="types">
        {state.ballot.map((item) => (
          <label className={`type${open ? "" : " is-soon"}`} key={item.id}>
            <input type="radio" name="choice" value={item.id} checked={choice === item.id} disabled={!open || !signedIn} onChange={() => setChoice(item.id)} />
            <b>{item.title}</b>
            <span>{item.text}</span>
          </label>
        ))}
      </div>
      <div className="action-stack" style={{ marginTop: 24 }}>
        {!open ? (
          <p className="hint">{state.opensOn ? `The first vote opens on ${state.opensOn} (00:00 UTC).` : "Not on yet: the vote starts after the token launches."}</p>
        ) : !signedIn ? (
          <p className="hint">Sign in with the wallet that holds the token (sidebar) to vote.</p>
        ) : (
          <button className="button button--blue chamfer" type="submit" disabled={busy || !choice || choice === state.yourVote}>
            {busy ? "Saving…" : state.yourVote ? "Change my vote" : "Vote"}
          </button>
        )}
        {open ? <p className="hint">{state.voters === 1 ? "1 wallet has" : `${state.voters} wallets have`} voted this week. Totals are counted when the vote closes.</p> : null}
        {notice ? <p className="hint" role="status">{notice}</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </form>
  );
}

"use client";
// Entering an open contest: no request, no approval. Any signed-in wallet (not the requester) seals an
// exploit to the arbiter for the next attempt number and submits it; the first condition-true wins.
// If another wallet's entry is being checked, the API says "busy" and nothing is used.
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Address } from "viem";
import { sealTo } from "@enclaus/core";
import { ApiCallError, callApi } from "@/lib/client/api";
import { errorText } from "@/lib/client/wallet";
import { HOLD_HOURS, type PublicTask, shortAddress, usdg } from "@/lib/task-view";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function ContestActions({ task, isRequester, wallet, buyUrl }: { task: PublicTask; isRequester: boolean; wallet: Address | null; buyUrl?: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exploit, setExploit] = useState("");

  async function run(label: string, action: () => Promise<string | void>) {
    setError(null);
    setNotice(null);
    setBusy(label);
    try {
      const message = await action();
      if (message) setNotice(message);
      router.refresh();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  const submit = () =>
    run("Sealing your exploit", async () => {
      if (!exploit.includes("contract Exploit")) throw new Error("The source must define contract Exploit with function run(address target).");
      const arbiter = await callApi<{ sealingPublicKey: string; sealingPublicKeyV2?: string | null }>("/api/arbiter");
      // Another wallet may be checked right now, or take the next attempt number first: re-read and
      // seal again, for up to two minutes. Nothing is used while waiting.
      for (let tries = 0; tries < 24; tries++) {
        const { task: current } = await callApi<{ task: PublicTask }>(`/api/tasks/${task.id}`);
        if (current.state === "open") {
          const attempt = current.attemptsUsed + 1;
          const box = await sealTo(exploit, arbiter.sealingPublicKeyV2 ?? arbiter.sealingPublicKey, `exploit:${task.id}:${attempt}`);
          setBusy("The arbiter is checking your entry (two runs)");
          try {
            const result = await callApi<{ verdict: { outcome: string }; task: PublicTask; pending?: string }>(`/api/tasks/${task.id}/submit`, { exploit: box, attempt });
            if (result.verdict.outcome !== "condition-true") return `Entry ${attempt}: ${result.verdict.outcome.replace("-", " ")}. The contest is still open; you can try again (5 entries a day).`;
            return `Condition true: you won. ${usdg(task.bountyUsdg)} is being locked for your wallet and released, usually within 10 minutes.`;
          } catch (caught) {
            const retry = caught instanceof ApiCallError && caught.status === 409 && /being checked|attempt number/.test(caught.message);
            if (!retry) throw caught;
          }
        } else if (current.state !== "checking") {
          throw new Error("This contest is no longer open.");
        }
        setBusy("Another entry is being checked; waiting for it");
        await sleep(5000);
      }
      throw new Error("Another entry is still being checked. Try again in a minute; nothing was used.");
    });

  const cancel = () => run("Cancelling", async () => void (await callApi(`/api/tasks/${task.id}/cancel`, {})));

  const disabled = busy !== null;
  const open = task.state === "open" || task.state === "checking";
  let actions: React.ReactNode;
  if (task.state === "paid") {
    actions = <span className="status status--pass">Won by {shortAddress(task.worker)} and paid</span>;
  } else if (task.state === "won" || task.state === "paying") {
    actions = <p className="hint">{shortAddress(task.worker)} won. The bounty is being locked for that wallet and released by the arbiter.</p>;
  } else if (task.state === "expired") {
    actions = <p className="hint">This contest ended without a winner. No money was locked, so nothing needs a refund.</p>;
  } else if (task.state === "cancelled") {
    actions = <p className="hint">This contest was cancelled.</p>;
  } else if (!wallet) {
    actions = <p className="hint">Sign in with your wallet (sidebar) to enter. No request or approval: {task.holderMin ? "any wallet holding the token minimum can submit." : "every wallet can submit."}</p>;
  } else if (isRequester) {
    actions = (
      <>
        <p className="hint">Your contest is open to every wallet.</p>
        {task.state === "open" ? <button className="button button--outline chamfer" type="button" onClick={cancel} disabled={disabled}>Cancel contest</button> : null}
      </>
    );
  } else if (open) {
    actions = (
      <>
        {task.holderMin ? <p className="hint">Holders only: the wallet you sign in with must have held at least {task.holderMin} tokens for the last {HOLD_HOURS} hours when you submit. Everyone can read the code on this page.{buyUrl ? <>{" "}<a className="tx-link" href={buyUrl} target="_blank" rel="noopener noreferrer">Get the token</a>.</> : null}</p> : null}
        <p className="hint">Read the contract and condition on this page, then submit an Exploit contract. It is sealed to the arbiter in your browser; nobody else sees it. Up to 5 entries a day per wallet.</p>
        <div className="field">
          <label htmlFor="exploit">Exploit.sol</label>
          <textarea id="exploit" rows={12} spellCheck={false} value={exploit} onChange={(e) => setExploit(e.target.value)} placeholder={"pragma solidity 0.8.24;\n\ncontract Exploit {\n    function run(address target) external { ... }\n}"} />
        </div>
        <button className="button button--blue chamfer" type="button" onClick={submit} disabled={disabled}>Seal and submit</button>
      </>
    );
  }

  return (
    <div className="block">
      <div className="block__head"><h2>{isRequester ? "Your contest" : "Enter this contest"}</h2></div>
      <div className="action-stack">
        {actions}
        {busy ? <p className="hint" role="status">{busy}…</p> : null}
        {notice ? <p className="hint" role="status">{notice}</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </div>
  );
}

"use client";
// What the person looking at a task can do, by role and state. Everything sealed is opened here, in
// the browser, with the key derived from the person's wallet signature (lib/client/keys.ts).
//   requester: approve a worker (lock the bounty on chain), decline, cancel, read own terms and verdicts
//   worker:    request, read the terms once approved, submit an exploit, retry payment
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Address, Hex } from "viem";
import { type AnySealedBox, type TaskTerms, openAnyText, sealTo } from "@enclaus/core";
import { refundTx } from "@enclaus/escrow";
import { callApi, ApiCallError } from "@/lib/client/api";
import { type ArbiterKeys, unlockKey } from "@/lib/client/keys";
import { errorText, sendOnRobinhood } from "@/lib/client/wallet";
import { type PublicTask, shortAddress, usdg } from "@/lib/task-view";

type Role = "requester" | "worker" | "viewer";

interface Detail {
  task: PublicTask;
  role: Role;
  boxes: { terms?: AnySealedBox[]; verdicts?: { attempt: number; box: AnySealedBox }[] };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** firstLook: set while the task is open to token holders only; `heldBack` = this viewer must wait until `until`. */
export function TaskActions({ task, role, wallet, paymentPending, firstLook = null }: { task: PublicTask; role: Role; wallet: Address | null; paymentPending: boolean; firstLook?: { until: string; heldBack: boolean } | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [terms, setTerms] = useState<TaskTerms | null>(null);
  const [verdicts, setVerdicts] = useState<{ attempt: number; message: string }[] | null>(null);
  const [exploit, setExploit] = useState("");

  /** Runs one action with a busy label; refreshes the server-rendered parts afterwards. */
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

  /** Opens the terms box sealed to this person's key. */
  async function openTerms(): Promise<{ terms: TaskTerms; text: string }> {
    const keys = await unlockKey(wallet!);
    const detail = await callApi<Detail>(`/api/tasks/${task.id}`);
    // Our copy is format v2 (named by key id) or v1 (named by the X25519 key), whichever it was sealed as.
    const box = detail.boxes.terms?.find((b) => b.to === keys.v2.keyId) ?? detail.boxes.terms?.find((b) => b.to === keys.v1.publicKey);
    if (!box) throw new Error("No copy of the terms is sealed to your key. Was the task posted from another wallet?");
    const text = await openAnyText(box, keys, `task-terms:${task.id}`);
    return { terms: JSON.parse(text) as TaskTerms, text };
  }

  const showTerms = () => run("Opening the sealed terms", async () => setTerms((await openTerms()).terms));

  const showVerdicts = () =>
    run("Opening the verdict details", async () => {
      const keys = await unlockKey(wallet!);
      const detail = await callApi<Detail>(`/api/tasks/${task.id}`);
      const opened = [];
      for (const v of detail.boxes.verdicts ?? []) {
        const details = JSON.parse(await openAnyText(v.box, keys, `verdict:${task.id}:${v.attempt}`)) as { message: string };
        opened.push({ attempt: v.attempt ?? 0, message: details.message });
      }
      setVerdicts(opened);
    });

  const request = () =>
    run("Requesting", async () => {
      const keys = await unlockKey(wallet!);
      // Both keys: the requester seals the terms to the v2 one; an older requester client uses v1.
      await callApi(`/api/tasks/${task.id}/request`, { workerKey: keys.v1.publicKey, workerKeyV2: keys.v2.publicKey });
    });

  const approveAndLock = () =>
    run("Preparing the escrow", async () => {
      // 1. Read our own terms first: the worker's copy is sealed from them after the lock.
      const { text } = await openTerms();
      // 2. Bull builds the agreement; our server checked every field before returning it.
      const prepared = await callApi<{ steps: { to: Address; data: Hex; value: string }[]; workerKey: string; workerKeyV2?: string | null }>(`/api/tasks/${task.id}/lock/prepare`, {});
      let lockTx: Hex | undefined;
      for (const [index, step] of prepared.steps.entries()) {
        setBusy(`Confirm in your wallet (${index + 1} of ${prepared.steps.length})`);
        lockTx = await sendOnRobinhood(wallet!, { to: step.to, data: step.data, value: BigInt(step.value) });
      }
      // 3. Seal the terms to the worker and prove the lock. The server reads the receipt itself,
      //    so wait until the transaction is mined.
      const workerTerms = await sealTo(text, prepared.workerKeyV2 ?? prepared.workerKey, `task-terms:${task.id}`);
      setBusy("Waiting for the lock to be mined");
      for (let i = 0; i < 60; i++) {
        try {
          await callApi(`/api/tasks/${task.id}/lock/confirm`, { txHash: lockTx, workerTerms });
          return `Locked ${usdg(task.bountyUsdg)} for ${shortAddress(task.worker)}. The terms are now sealed to them.`;
        } catch (caught) {
          if (!(caught instanceof ApiCallError && caught.status === 404)) throw caught;
          await sleep(2000);
        }
      }
      throw new Error(`The lock transaction ${lockTx} is not mined yet. Reload this page in a minute and press Approve again only if it failed.`);
    });

  const decline = () => run("Declining", async () => void (await callApi(`/api/tasks/${task.id}/decline`, {})));
  const cancel = () => run("Cancelling", async () => void (await callApi(`/api/tasks/${task.id}/cancel`, {})));

  const submit = () =>
    run("Sealing your exploit", async () => {
      if (!exploit.includes("contract Exploit")) throw new Error("The source must define contract Exploit with function run(address target).");
      const arbiter = await callApi<ArbiterKeys>("/api/arbiter");
      const attempt = task.attemptsUsed + 1;
      const box = await sealTo(exploit, arbiter.sealingPublicKeyV2 ?? arbiter.sealingPublicKey, `exploit:${task.id}:${attempt}`);
      setBusy("The arbiter is checking (two runs)");
      const result = await callApi<{ verdict: { outcome: string }; task: PublicTask; pending?: string }>(`/api/tasks/${task.id}/submit`, { exploit: box });
      if (result.verdict.outcome !== "condition-true") return `Attempt ${attempt}: ${result.verdict.outcome.replace("-", " ")}. ${result.task.state === "working" ? "You can try again." : "No attempts left."}`;
      return result.pending ? `Condition true. Payment not sent yet: ${result.pending}` : `Condition true. ${usdg(task.bountyUsdg)} released to your wallet.`;
    });

  const refund = () =>
    run("Sending the refund", async () => {
      // Anyone may send refund(id) once the agreement has expired; the USDG always goes back to the requester.
      const hash = await sendOnRobinhood(wallet!, refundTx(BigInt(task.agreementId!), (task.agreementContract ?? undefined) as `0x${string}` | undefined));
      setBusy("Waiting for the refund to be mined");
      for (let i = 0; i < 60; i++) {
        try {
          await callApi(`/api/tasks/${task.id}/refund`, { txHash: hash });
          return `Refunded: ${usdg(task.bountyUsdg)} is back in your wallet.`;
        } catch (caught) {
          if (!(caught instanceof ApiCallError && caught.status === 404)) throw caught;
          await sleep(2000);
        }
      }
      throw new Error(`The refund transaction ${hash} is not mined yet. Reload this page in a minute.`);
    });

  const settle = () =>
    run("Asking the arbiter to release", async () => {
      const result = await callApi<{ pending?: string }>(`/api/tasks/${task.id}/settle`, {});
      return result.pending ? `Not paid yet: ${result.pending}` : "Paid.";
    });

  const signedOut = !wallet;
  const disabled = busy !== null;
  const button = (label: string, onClick: () => void, kind = "button--blue") => (
    <button className={`button ${kind} chamfer`} type="button" onClick={onClick} disabled={disabled}>{label}</button>
  );

  let actions: React.ReactNode = null;
  if (signedOut && task.state === "open" && firstLook) {
    actions = <p className="hint">First look for token holders: every wallet can ask for this task from {firstLook.until}. Holders can sign in (sidebar) to ask now. <a href="/docs/token">How first look works</a></p>;
  } else if (signedOut) {
    actions = <p className="hint">Sign in with your wallet (sidebar) to request this task or to act on your own.</p>;
  } else if (role === "requester") {
    actions = (
      <>
        {task.state === "open" ? <p className="hint">Published. Waiting for a worker to ask.</p> : null}
        {task.state === "requested" ? (
          <>
            <p className="hint">{shortAddress(task.worker)} asked to take this task. Approving locks {usdg(task.bountyUsdg)} in Bull&apos;s escrow for them and seals the terms to their key.</p>
            {button(`Approve and lock ${usdg(task.bountyUsdg)}`, approveAndLock)}
            {button("Decline", decline, "button--ink")}
          </>
        ) : null}
        {["draft", "open", "requested"].includes(task.state) ? button("Cancel task", cancel, "button--outline") : null}
        {["working", "checking", "exhausted"].includes(task.state) && task.agreementExpiresAt && !paymentPending ? (
          Date.now() / 1000 >= task.agreementExpiresAt ? (
            <>
              <p className="hint">The deadline has passed without a payout. Get your {usdg(task.bountyUsdg)} back from the escrow (you pay a little gas).</p>
              {button(`Refund ${usdg(task.bountyUsdg)}`, refund)}
            </>
          ) : (
            <p className="hint">If no exploit is confirmed by {new Date(task.agreementExpiresAt * 1000).toLocaleString()}, you can take the {usdg(task.bountyUsdg)} back here.</p>
          )
        ) : null}
        {button("Read your sealed terms", showTerms, "button--ink")}
        {task.attemptsUsed > 0 ? button("Open verdict details", showVerdicts, "button--ink") : null}
      </>
    );
  } else if (role === "worker") {
    actions = (
      <>
        {task.state === "requested" ? <p className="hint">Requested. Waiting for the requester to approve you and lock the bounty.</p> : null}
        {task.state === "working" ? (
          <>
            {button("Read the sealed terms", showTerms, "button--ink")}
            <div className="field">
              <label htmlFor="exploit">Exploit.sol (attempt {task.attemptsUsed + 1} of {task.maxAttempts})</label>
              <textarea id="exploit" rows={12} spellCheck={false} value={exploit} onChange={(e) => setExploit(e.target.value)} placeholder={"pragma solidity 0.8.24;\n\ncontract Exploit {\n    function run(address target) external { ... }\n}"} />
            </div>
            {button("Seal and submit", submit)}
          </>
        ) : null}
        {task.state === "exhausted" ? <p className="hint">No attempts left. The bounty returns to the requester after the deadline.</p> : null}
      </>
    );
  } else if (task.state === "open" && firstLook?.heldBack) {
    actions = <p className="hint">First look for token holders: every wallet can ask for this task from {firstLook.until}. <a href="/docs/token">How first look works</a></p>;
  } else if (task.state === "open") {
    actions = (
      <>
        {firstLook ? <span className="status status--info">First look for holders until {firstLook.until}</span> : null}
        <p className="hint">Asking shares your wallet with the requester. You see the sealed terms only after they approve you.</p>
        {button("Request this task", request)}
      </>
    );
  } else {
    actions = <p className="hint">This task is taken.</p>;
  }

  return (
    <div className="block">
      <div className="block__head"><h2>{role === "viewer" ? "Take this task" : `You are the ${role}`}</h2></div>
      <div className="action-stack">
        {paymentPending && role !== "viewer" ? (
          <>
            <p className="hint">A signed verdict says the condition is true. The payment has not gone through yet.</p>
            {button("Retry payment", settle)}
          </>
        ) : null}
        {task.state === "paid" ? <span className="status status--pass">Paid to {shortAddress(task.worker)}</span> : null}
        {actions}
        {busy ? <p className="hint" role="status">{busy}…</p> : null}
        {notice ? <p className="hint" role="status">{notice}</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
      {terms ? (
        <div className="opened">
          <h3>Sealed terms (opened in this browser)</h3>
          <pre className="sealed-view">{`condition: ${JSON.stringify(terms.condition)}\nattempts:  ${terms.maxAttempts}\nscenario:  ${terms.target.kind === "source" ? `${terms.target.scenarioEth} ETH` : terms.target.address}\n\n${terms.target.kind === "source" ? terms.target.source : ""}`}</pre>
        </div>
      ) : null}
      {verdicts ? (
        <div className="opened">
          <h3>Verdict details (sealed to you)</h3>
          {verdicts.length ? verdicts.map((v) => <p className="hint" key={v.attempt}>Attempt {v.attempt}: {v.message}</p>) : <p className="hint">None yet.</p>}
        </div>
      ) : null}
    </div>
  );
}

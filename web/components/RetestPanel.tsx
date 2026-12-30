"use client";
// Requester only, after a paid task that hands over its exploit (docs/plan-retest.md): open the exploit,
// then send fixed code to run the same exploit against it. The exploit opens and the fix is sealed here,
// in the browser; the server sees neither.
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Address } from "viem";
import { type AnySealedBox, type FixSubmission, openAnyText, randomSalt, sealTo, validateFix } from "@enclaus/core";
import { callApi } from "@/lib/client/api";
import { type ArbiterKeys, SealingSecretNeeded, unlockKey } from "@/lib/client/keys";
import { errorText } from "@/lib/client/wallet";
import { RETESTS_INCLUDED, RETEST_TEXT, type RetestView, nextRetestNumber, retestsLeft } from "@/lib/retest-rules";
import { SealingSecretPanel } from "./SealingSecretPanel";

interface RetestDetails {
  message: string;
  changes: string[];
  fixSalt: string;
}

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** Opens a box sealed to the requester, or asks for their sealing secret when this browser lacks it. */
async function openOwn(wallet: Address, box: AnySealedBox, context: string): Promise<string> {
  const keys = await unlockKey(wallet);
  try {
    return await openAnyText(box, keys, context);
  } catch (caught) {
    if (!keys.v3) throw new SealingSecretNeeded("import");
    throw caught;
  }
}

export function RetestPanel({ taskId, attempt, wallet, until, open, retests }: { taskId: string; attempt: number; wallet: Address; until: number; open: boolean; retests: RetestView[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exploit, setExploit] = useState<string | null>(null);
  const [fix, setFix] = useState("");
  const [details, setDetails] = useState<Record<number, RetestDetails>>({});
  const [secretNeed, setSecretNeed] = useState<SealingSecretNeeded["need"] | null>(null);
  const left = retestsLeft(retests);

  async function run(label: string, action: () => Promise<void>) {
    setError(null);
    setBusy(label);
    try {
      await action();
    } catch (caught) {
      if (caught instanceof SealingSecretNeeded) setSecretNeed(caught.need);
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  const openExploit = () =>
    run("Asking the arbiter for the exploit", async () => {
      const { exploit: box } = await callApi<{ exploit: AnySealedBox }>(`/api/tasks/${taskId}/deliver`, {});
      setExploit(await openOwn(wallet, box, `delivered-exploit:${taskId}:${attempt}`));
    });

  async function showDetails(number: number, box: AnySealedBox) {
    const opened = JSON.parse(await openOwn(wallet, box, `retest:${taskId}:${number}`)) as RetestDetails;
    setDetails((current) => ({ ...current, [number]: opened }));
  }

  const openDetails = (number: number) =>
    run("Opening the details", async () => {
      const detail = await callApi<{ boxes: { retests?: { number: number; details: AnySealedBox | null }[] } }>(`/api/tasks/${taskId}`);
      const box = detail.boxes.retests?.find((retest) => retest.number === number)?.details;
      if (!box) throw new Error("The details of this retest were deleted: they are kept for 30 days.");
      await showDetails(number, box);
    });

  const sendFix = () =>
    run("Sealing your fix", async () => {
      const submission: FixSubmission = { v: 1, source: fix, salt: randomSalt() };
      validateFix(submission);
      const arbiter = await callApi<ArbiterKeys>("/api/arbiter");
      if (!arbiter.sealingPublicKeyV2) throw new Error("The arbiter has no post-quantum key now, so nothing can be sealed to it. Try again later.");
      const number = nextRetestNumber(retests);
      const box = await sealTo(JSON.stringify(submission), arbiter.sealingPublicKeyV2, `fix:${taskId}:${number}`);
      setBusy("The arbiter runs the exploit on both versions. Keep this page open");
      const result = await callApi<{ details: AnySealedBox }>(`/api/tasks/${taskId}/retest`, { fix: box, number });
      // The result is recorded by now: show it even if opening the details fails.
      router.refresh();
      await showDetails(number, result.details);
    });

  return (
    <div className="block retest">
      <div className="block__head"><h2>Exploit and retest</h2><span>Until {day(until)}</span></div>
      <div className="action-stack">
        {open ? (
          <>
            <p className="hint">The worker is paid, so the exploit is yours to read. Only your key opens it.</p>
            <button className="button button--ink chamfer" type="button" onClick={openExploit} disabled={busy !== null}>Open the exploit</button>
            {left > 0 ? (
              <>
                <div className="field">
                  <label htmlFor="fix">Your fixed code ({left} of {RETESTS_INCLUDED} retests left)</label>
                  <textarea id="fix" rows={12} spellCheck={false} value={fix} onChange={(event) => setFix(event.target.value)} placeholder={"// The whole file, with the same Scenario contract as the original."} />
                </div>
                <button className="button button--blue chamfer" type="button" onClick={sendFix} disabled={busy !== null || !fix.trim()}>Seal and retest</button>
                <p className="hint">Works for tasks posted with source code, not for a deployed contract. A retest covers this one exploit. It does not look for other bugs or check that the contract still works for its users.</p>
              </>
            ) : <p className="hint">All {RETESTS_INCLUDED} retests are used.</p>}
          </>
        ) : <p className="hint">The exploit and retests were available for 30 days after payment.</p>}
        {busy ? <p className="hint" role="status">{busy}…</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
      {secretNeed ? <SealingSecretPanel wallet={wallet} need={secretNeed} onReady={() => { setSecretNeed(null); setError(null); }} /> : null}
      {exploit !== null ? (
        <div className="opened">
          <h3>Exploit (opened in this browser)</h3>
          <pre className="sealed-view">{exploit}</pre>
        </div>
      ) : null}
      {retests.length ? (
        <div className="opened">
          <h3>Retests</h3>
          <ol className="retests">
            {retests.map((retest) => {
              const text = RETEST_TEXT[retest.result];
              const opened = details[retest.number];
              return (
                <li key={retest.number}>
                  <div className="retests__head"><span className={`status ${text.cls}`}>{text.title}</span><time>{day(retest.createdAt)}</time></div>
                  <p className="hint">{text.body}</p>
                  {opened ? (
                    <>
                      {/* Only a run without an answer needs the reason: the other results say it above. */}
                      {retest.result === "not-tested" ? <p className="hint">{opened.message}</p> : null}
                      {opened.changes.length ? <ul className="retests__changes">{opened.changes.map((change) => <li key={change}>{change}</li>)}</ul> : null}
                      <p className="hint">Salt for this fix: <code>{opened.fixSalt}</code>. Keep it if you may want to show later which code was tested.</p>
                    </>
                  ) : <button className="button button--outline chamfer" type="button" onClick={() => openDetails(retest.number)} disabled={busy !== null}>Open details</button>}
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}
    </div>
  );
}

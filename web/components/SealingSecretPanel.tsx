"use client";
// Sets up the wallet's sealing secret in this browser (docs/plan-pq-v3.md, 1b option C): create one and
// save the backup file, or import the backup made on another device. Shown wherever something is about
// to be sealed to the person's own key (posting, requesting) and no backed-up secret exists yet.
import { useState } from "react";
import type { Address } from "viem";
import type { SealingBackup } from "@enclaus/core";
import { type SealingSecretNeed, confirmSealingBackup, createSealingSecret, importSealingSecret, sealingBackupFile } from "@/lib/client/keys";
import { errorText } from "@/lib/client/wallet";

/** Saves the backup as enclaus-sealing-<address>.json through the browser's download. */
function downloadBackup(backup: SealingBackup) {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `enclaus-sealing-${backup.address}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function SealingSecretPanel({ wallet, need, onReady }: { wallet: Address; need: SealingSecretNeed; onReady: () => void }) {
  const [step, setStep] = useState<"start" | "downloaded">(need === "not-backed-up" ? "downloaded" : "start");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(label: string, action: () => Promise<void>) {
    setError(null);
    setBusy(label);
    try {
      await action();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(null);
    }
  }

  const create = () => act("Creating your sealing secret", async () => {
    downloadBackup(await createSealingSecret(wallet));
    setStep("downloaded");
  });
  const downloadAgain = () => act("Preparing the backup file", async () => downloadBackup(await sealingBackupFile(wallet)));
  const confirm = () => act("Saving", async () => {
    await confirmSealingBackup(wallet);
    onReady();
  });
  const importFile = (file: File | undefined) => file && act("Importing your backup", async () => {
    await importSealingSecret(wallet, await file.text());
    onReady();
  });

  return (
    <div className="opened">
      <h3>Your sealing secret</h3>
      <div className="action-stack">
        <p className="hint">
          What is sealed to you (your copy of the terms, verdict details) now uses a key made from your wallet&apos;s signature and a random secret kept in this browser.
          A broken wallet key alone, for example by a future quantum computer, then opens nothing. <a href="/docs/privacy">Why</a>
        </p>
        {need === "import" ? (
          <p className="hint">This task was sealed to you with the secret from another browser. Choose its backup file, enclaus-sealing-{wallet.toLowerCase()}.json. A new secret would not open it.</p>
        ) : step === "start" ? (
          <>
            <p className="hint">New here: create the secret. A backup file downloads; keep it safe and private. You need it to read your sealed tasks on another device or after clearing this browser.</p>
            <button className="button button--blue chamfer" type="button" onClick={create} disabled={busy !== null}>Create and download the backup</button>
          </>
        ) : (
          <>
            <p className="hint">Check that enclaus-sealing-{wallet.toLowerCase()}.json is saved somewhere you will find it again (not only in Downloads on this device). Without it, a lost browser means you cannot open what was sealed to you; checks and payouts still work.</p>
            <button className="button button--blue chamfer" type="button" onClick={confirm} disabled={busy !== null}>I saved the backup file</button>
            <button className="button button--ink chamfer" type="button" onClick={downloadAgain} disabled={busy !== null}>Download it again</button>
          </>
        )}
        <div className="field">
          <label htmlFor="sealing-backup">{need === "import" ? "Your backup file" : "Already have a backup from another device?"}</label>
          <input id="sealing-backup" type="file" accept=".json,application/json" onChange={(e) => void importFile(e.target.files?.[0])} disabled={busy !== null} />
        </div>
        {busy ? <p className="hint" role="status">{busy}…</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </div>
  );
}

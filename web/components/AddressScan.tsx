"use client";
// Scan a deployed contract by its address: the scan API fetches the verified source from Sourcify and runs Kestrel.
// Free, no wallet, a few a day per visitor. Only the address leaves the browser. One-file contracts only for now;
// for anything else the page says so and points to pasting the source.
import Link from "next/link";
import { useRef, useState } from "react";
import { Icon } from "./Icon";
import { writeClipboard } from "@/lib/client/clipboard";
import { ADDRESS_RE, type AddressScanAnswer, NOT_AN_AUDIT, SCAN_API_URL, SCAN_STEP_LABEL, parseAddressScan, resultHeading, sharePath } from "@/lib/kestrel-scan";

const EXPLORER_ADDRESS = "https://robinhoodchain.blockscout.com/address/";

type Stage = { name: "idle" } | { name: "working" } | { name: "done"; address: string; answer: AddressScanAnswer };

export function AddressScan() {
  const [address, setAddress] = useState("");
  const [stage, setStage] = useState<Stage>({ name: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const busy = stage.name === "working";
  const trimmed = address.trim();
  const valid = ADDRESS_RE.test(trimmed);

  async function scan(event: React.FormEvent) {
    event.preventDefault();
    if (!valid || busy) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setStage({ name: "working" });
    try {
      const response = await fetch(`${SCAN_API_URL}/v1/scan-address/${trimmed}`, { cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal });
      setStage({ name: "done", address: trimmed, answer: parseAddressScan(response.status, await response.json().catch(() => null)) });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return setStage({ name: "idle" });
      setStage({ name: "done", address: trimmed, answer: { ok: false, kind: "other", text: "Could not reach the scan API. Try again in a minute." } });
    } finally {
      abortRef.current = null;
    }
  }

  return (
    <section className="block">
      <div className="block__head"><h2>Contract address</h2></div>
      <form onSubmit={scan}>
        <div className="fields">
          <div className="field field--wide">
            <label htmlFor="scan-address">Contract address on Robinhood Chain</label>
            <input id="scan-address" className="code" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" inputMode="text" />
            {trimmed && !valid ? <p className="form-error" role="status">That is not a contract address (0x followed by 40 hex characters).</p> : null}
            <p className="hint">The contract must be verified (Sourcify or Blockscout). A multi-file contract is flattened and scanned. Free, no wallet, 3 scans a day per visitor.</p>
          </div>
        </div>
        <div className="precheck-actions" style={{ marginTop: "var(--space-4)" }}>
          <button className="button button--blue chamfer" type="submit" disabled={busy || !valid}>Scan with Kestrel</button>
          {busy ? <button className="button button--outline chamfer" type="button" onClick={() => abortRef.current?.abort()}>Stop</button> : null}
        </div>
      </form>

      {busy ? <div className="precheck-verify" role="status"><p>Fetching the verified source, then Kestrel tries to break it on a fresh local chain. This takes up to 45 seconds.</p></div> : null}
      {stage.name === "done" ? <Answer address={stage.address} answer={stage.answer} /> : null}
    </section>
  );
}

function Answer({ address, answer }: { address: string; answer: AddressScanAnswer }) {
  if (!answer.ok) {
    return (
      <div className="precheck-verify precheck-verify--fail precheck-verify--stack" role="alert">
        {answer.step ? <p className="precheck-step">Could not check. Stopped at: {SCAN_STEP_LABEL[answer.step]}</p> : null}
        <p>{answer.text}</p>
        {answer.nextStep ? <p><strong>What you can do:</strong> {answer.nextStep}</p> : null}
        {answer.nextStep ? null : <p className="hint">If you have the source, paste it in <Link href="/app/precheck">Pre-check</Link> and scan it there (free for holders, otherwise 0.10 USDG).</p>}
        {answer.shareId ? <ShareResult id={answer.shareId} /> : null}
      </div>
    );
  }
  const { result } = answer;
  return (
    <div className="precheck-verify precheck-verify--ok" style={{ display: "block" }} role="status">
      <div className="precheck-model">
        <span className="precheck-tag"><Icon name={result.found ? "check" : "x"} size={16} />{resultHeading(result)}</span>
        <span className="precheck-tag">{answer.contractName || "Contract"}{answer.compiler ? `, solc ${answer.compiler}` : ""}</span>
      </div>
      <p>{result.summary}</p>
      <p className="hint">
        <a href={`${EXPLORER_ADDRESS}${address}`} target="_blank" rel="noreferrer">{address}</a>. Kestrel tried {result.tried} candidate exploits
        {result.durationMs ? ` in ${(result.durationMs / 1000).toFixed(0)} s` : ""} on a fresh local copy set up by the scan, not on the live contract or its real state. A search by fixed patterns, not an AI opinion. {NOT_AN_AUDIT}
      </p>
      {answer.shareId ? <ShareResult id={answer.shareId} /> : null}
      {result.exploitSource ? (
        <details>
          <summary>Show the exploit</summary>
          <pre className="sealed-view"><code>{result.exploitSource}</code></pre>
        </details>
      ) : null}
    </div>
  );
}

/** A link to this result's public page. The scan API gives one only for none found and could not check. */
function ShareResult({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const url = typeof window === "undefined" ? sharePath(id) : `${window.location.origin}${sharePath(id)}`;
  async function copy() {
    if (await writeClipboard(url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }
  return (
    <div className="share-result">
      <a href={sharePath(id)} target="_blank" rel="noreferrer">Open the result page</a>
      <button className="button button--outline chamfer button--small" type="button" onClick={copy}><Icon name="copy" size={16} />{copied ? "Copied" : "Copy link"}</button>
      <span className="hint">Anyone with the link sees this result. Kept for 90 days.</span>
    </div>
  );
}

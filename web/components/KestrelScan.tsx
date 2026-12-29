"use client";
// "Scan with Kestrel": sends one contract to the scan API and shows what came back, apart from any AI answer.
// Free for a wallet that holds the token (one signature, the holder pass); otherwise 0.10 USDG, paid by signing one
// authorisation after the user presses Pay. The browser talks to kestrel.enclaus.dev directly; the source is the
// one thing sent, and the scan API does not keep it.
import Link from "next/link";
import { useRef, useState } from "react";
import { type Address, createWalletClient, custom } from "viem";
import { solidityCodeLength } from "@enclaus/core";
import { Icon } from "./Icon";
import { encodeHolderPass, endOfUtcDay, holderPassMessage } from "@/lib/holder-pass";
import {
  AUTHORIZATION_TYPES,
  type CouldNotCheck,
  NOT_AN_AUDIT,
  type Offer,
  SCAN_API_URL,
  SCAN_MAX_RAW_CHARS,
  SCAN_MAX_SOURCE_CHARS,
  SCAN_STEP_LABEL,
  type ScanResult,
  authorizationDomain,
  buildAuthorization,
  couldNotCheckOf,
  formatUsdg,
  parseOffer,
  parseScanResult,
  paymentHeader,
  paymentTransaction,
  refuseOffer,
  resultHeading,
} from "@/lib/kestrel-scan";

type Stage =
  | { name: "idle" }
  | { name: "working"; text: string }
  | { name: "offer"; offer: Offer; why: string }
  | { name: "done"; result: ScanResult; how: "free" | "paid"; transaction: string | null }
  | { name: "error"; text: string; why?: CouldNotCheck };

/** One holder pass per wallet and UTC day, kept in memory only (not in storage), so a second scan does not ask again. */
let heldPass: { wallet: string; validUntil: bigint; header: string } | null = null;

const EXPLORER_TX = "https://robinhoodchain.blockscout.com/tx/";

export function KestrelScan({ source, onPostAsTask }: { source: string; onPostAsTask?: () => void }) {
  const [stage, setStage] = useState<Stage>({ name: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const busy = stage.name === "working";

  const post = (headers: Record<string, string>, signal: AbortSignal) =>
    fetch(`${SCAN_API_URL}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ source }), signal, cache: "no-store", referrerPolicy: "no-referrer" });

  async function walletClient() {
    if (!window.ethereum) throw new Error("No browser wallet found. Install one (for example Rabby or MetaMask) and reload.");
    const client = createWalletClient({ transport: custom(window.ethereum) });
    const [account] = await client.requestAddresses();
    return { client, account };
  }

  async function finish(response: Response, how: "free" | "paid") {
    const body = await response.json().catch(() => null);
    const result = parseScanResult(body);
    if (!result) throw new ScanApiError(typeof body?.error === "string" ? body.error : `The scan API answered ${response.status}.`, couldNotCheckOf(body));
    setStage({ name: "done", result, how, transaction: paymentTransaction(response.headers.get("payment-response")) });
  }

  async function start() {
    if (!source.trim()) return setStage({ name: "error", text: "Paste a contract first." });
    if (source.length > SCAN_MAX_RAW_CHARS || solidityCodeLength(source) > SCAN_MAX_SOURCE_CHARS) return setStage({ name: "error", text: `A scan takes at most ${SCAN_MAX_SOURCE_CHARS.toLocaleString("en-US")} characters of code (comments do not count), and ${SCAN_MAX_RAW_CHARS.toLocaleString("en-US")} characters as sent.` });
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setStage({ name: "working", text: "Connecting your wallet…" });
      const { client, account } = await walletClient();

      // A free scan first, when the wallet may have one left today. The scan API decides who is a holder.
      const free = await fetch(`${SCAN_API_URL}/v1/free/${account}`, { cache: "no-store", signal: controller.signal }).then((r) => r.json()).catch(() => ({ on: false }));
      let response: Response | null = null;
      if (free?.on && free.leftToday > 0) {
        const validUntil = endOfUtcDay(BigInt(Math.floor(Date.now() / 1000)));
        if (!heldPass || heldPass.wallet !== account || heldPass.validUntil < BigInt(Math.floor(Date.now() / 1000)) + 60n) {
          setStage({ name: "working", text: "Sign the holder pass in your wallet (no transaction, nothing spent)…" });
          const signature = await client.signMessage({ account, message: holderPassMessage(account, validUntil) });
          heldPass = { wallet: account, validUntil, header: encodeHolderPass(account, validUntil, signature) };
        }
        setStage({ name: "working", text: "Kestrel is searching on a fresh chain. This can take a minute…" });
        response = await post({ "X-Holder-Pass": heldPass.header }, controller.signal);
        if (response.status === 200) return await finish(response, "free");
      } else {
        response = await post({}, controller.signal);
      }

      if (response.status !== 402) return await finish(response, "free"); // an error with its own text
      const body = await response.json().catch(() => ({}));
      const offer = parseOffer(response.headers.get("payment-required"));
      if (!offer) throw new Error("The scan API did not send a usable payment offer.");
      const refusal = refuseOffer(offer);
      if (refusal) throw new Error(refusal);
      const why = typeof body?.freeScan === "string" ? body.freeScan : "Free scans are for wallets that hold the token.";
      setStage({ name: "offer", offer, why });
    } catch (caught) {
      setStage(toError(caught));
    } finally {
      abortRef.current = null;
    }
  }

  async function pay(offer: Offer) {
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setStage({ name: "working", text: "Sign the payment in your wallet. It is one authorisation, you send no transaction…" });
      const { client, account } = await walletClient();
      try {
        await window.ethereum?.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1237" }] }); // Robinhood Chain; some wallets insist
      } catch {
        // not available in this wallet: signing may still work
      }
      const authorization = buildAuthorization(offer, account as Address, BigInt(Math.floor(Date.now() / 1000)));
      const signature = await client.signTypedData({ account, domain: authorizationDomain(offer), types: AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization", message: authorization });
      setStage({ name: "working", text: "Paid by signature. Kestrel is searching on a fresh chain. This can take a minute…" });
      const response = await post({ "PAYMENT-SIGNATURE": paymentHeader(offer, authorization, signature) }, controller.signal);
      if (response.status === 402) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body?.reason === "string" || typeof body?.error === "string" ? `Payment not accepted: ${body.error ?? body.reason}` : "The payment was not accepted, and nothing was charged.");
      }
      await finish(response, "paid");
    } catch (caught) {
      setStage(toError(caught));
    } finally {
      abortRef.current = null;
    }
  }

  return (
    <div className="kestrel-scan">
      <div className="precheck-actions">
        <button className="button button--outline chamfer" type="button" onClick={() => void start()} disabled={busy || !source.trim()}>
          Scan with Kestrel
        </button>
        {busy ? <button className="button button--outline chamfer" type="button" onClick={() => abortRef.current?.abort()}>Stop</button> : null}
      </div>

      {stage.name === "working" ? <div className="precheck-verify" role="status"><p>{stage.text}</p></div> : null}
      {stage.name === "error" ? (
        <div className="form-error form-error--stack" role="alert">
          {stage.why?.step ? <p className="precheck-step">Could not check. Stopped at: {SCAN_STEP_LABEL[stage.why.step]}</p> : null}
          <p>{stage.text}</p>
          {stage.why?.nextStep ? <p><strong>What you can do:</strong> {stage.why.nextStep}</p> : null}
        </div>
      ) : null}

      {stage.name === "offer" ? (
        <div className="precheck-verify" role="status">
          <p>
            {stage.why} You can pay for this scan instead: <strong>{formatUsdg(stage.offer.amount)} USDG</strong>, one signature, taken only if the scan runs. See <Link href="/app/holder">Holder pass</Link> for free scans.
          </p>
          <div className="precheck-actions" style={{ marginTop: "var(--space-3)" }}>
            <button className="button button--blue chamfer" type="button" onClick={() => void pay(stage.offer)}>Pay {formatUsdg(stage.offer.amount)} USDG and scan</button>
            <button className="button button--outline chamfer" type="button" onClick={() => setStage({ name: "idle" })}>Not now</button>
          </div>
        </div>
      ) : null}

      {stage.name === "done" ? <ScanCard result={stage.result} how={stage.how} transaction={stage.transaction} onPostAsTask={onPostAsTask} /> : null}
    </div>
  );
}

function ScanCard({ result, how, transaction, onPostAsTask }: { result: ScanResult; how: "free" | "paid"; transaction: string | null; onPostAsTask?: () => void }) {
  return (
    <div className="precheck-verify precheck-verify--ok" style={{ display: "block" }}>
      <div className="precheck-model">
        <span className="precheck-tag"><Icon name={result.found ? "check" : "x"} size={16} />{resultHeading(result)}</span>
        <span className="precheck-tag">Kestrel scan, {how === "free" ? "free" : "paid"}</span>
      </div>
      <p>{result.summary}</p>
      <p className="hint">
        Tried {result.tried} candidate exploits{result.durationMs ? ` in ${(result.durationMs / 1000).toFixed(0)} s` : ""}. This is a search by fixed patterns on a fresh chain, not an AI opinion. {NOT_AN_AUDIT}
        {transaction ? <> Payment: <a href={`${EXPLORER_TX}${transaction}`} target="_blank" rel="noreferrer">transaction</a>.</> : null}
      </p>
      {result.exploitSource ? (
        <details>
          <summary>Show the exploit</summary>
          <pre className="sealed-view"><code>{result.exploitSource}</code></pre>
        </details>
      ) : null}
      {onPostAsTask ? (
        <div className="precheck-actions" style={{ marginTop: "var(--space-3)" }}>
          <button className="button button--outline chamfer" type="button" onClick={onPostAsTask}>Post as task</button>
        </div>
      ) : null}
    </div>
  );
}

/** A refusal from the scan API, with the step that stopped and what to do next when the API sent them. */
class ScanApiError extends Error {
  why: CouldNotCheck;
  constructor(message: string, why: CouldNotCheck) {
    super(message);
    this.why = why;
  }
}

function toError(caught: unknown): Stage {
  if (caught instanceof DOMException && caught.name === "AbortError") return { name: "idle" };
  if (caught instanceof ScanApiError) return { name: "error", text: caught.message.slice(0, 300), why: caught.why };
  const text = caught instanceof Error ? caught.message : String(caught);
  return { name: "error", text: /reject|denied|cancel/i.test(text) ? "Cancelled in the wallet. Nothing was sent or charged." : text.slice(0, 300) };
}

"use client";
// Makes a holder pass for free Kestrel scans: connect the browser wallet, sign one plain message (no
// transaction, nothing spent), copy the pass into a scan request's X-Holder-Pass header. Also shows
// whether free scans are on and how many the wallet has left today, from the scan API itself.
import { useEffect, useState } from "react";
import { type Address, createWalletClient, custom } from "viem";
import { Icon } from "./Icon";
import { writeClipboard } from "@/lib/client/clipboard";
import { SCAN_API_URL, encodeHolderPass, endOfUtcDay, holderPassMessage } from "@/lib/holder-pass";

interface FreeInfo {
  on: boolean;
  perDay?: number;
  leftToday?: number;
  minTokens?: string;
  token?: string;
}

export function HolderPass() {
  const [wallet, setWallet] = useState<Address | null>(null);
  const [pass, setPass] = useState<string | null>(null);
  const [until, setUntil] = useState<string | null>(null);
  const [info, setInfo] = useState<FreeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  // Is it on at all (before any wallet), and later: how many the wallet has left today.
  useEffect(() => {
    const url = wallet ? `${SCAN_API_URL}/v1/free/${wallet}` : `${SCAN_API_URL}/v1`;
    fetch(url, { cache: "no-store" })
      .then((response) => response.json())
      .then((body) => setInfo(wallet ? body : body.freeScans ? { on: true, ...body.freeScans } : { on: false }))
      .catch(() => setInfo(null));
  }, [wallet]);

  async function sign() {
    setError(null);
    if (!window.ethereum) {
      setError("No browser wallet found. Install one (for example Rabby or MetaMask) and reload.");
      return;
    }
    setBusy(true);
    try {
      const client = createWalletClient({ transport: custom(window.ethereum) });
      const [account] = await client.requestAddresses();
      const validUntil = endOfUtcDay(BigInt(Math.floor(Date.now() / 1000)));
      const signature = await client.signMessage({ account, message: holderPassMessage(account, validUntil) });
      setWallet(account);
      setPass(encodeHolderPass(account, validUntil, signature));
      setUntil(new Date(Number(validUntil) * 1000).toISOString().slice(0, 16).replace("T", " "));
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      setError(/reject|denied|cancel/i.test(text) ? "Signing cancelled in the wallet." : text);
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (pass && (await writeClipboard(pass))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  return (
    <>
      <section className="block">
        <div className="block__head"><h2>Free scans</h2></div>
        <dl className="kv">
          <div><dt>Status</dt><dd>{info === null ? "Checking…" : info.on ? "On" : "Not on yet: they start once the token exists"}</dd></div>
          {info?.on ? <div><dt>Free scans a day</dt><dd>{info.perDay}</dd></div> : null}
          {info?.on && info.minTokens ? <div><dt>Holder amount</dt><dd>{info.minTokens} {info.token}</dd></div> : null}
          {info?.on && wallet ? <div><dt>Left today for {wallet.slice(0, 6)}…{wallet.slice(-4)}</dt><dd>{info.leftToday}</dd></div> : null}
          <div><dt>Resets</dt><dd>00:00 UTC</dd></div>
        </dl>
      </section>

      <section className="block">
        <div className="block__head"><h2>Your holder pass</h2></div>
        <p className="hint">One signature from the wallet that holds the token. No transaction, nothing spent. The pass lasts until the end of today (UTC); sign a new one tomorrow.</p>
        <div className="action-stack">
          <button className="button button--blue chamfer" type="button" onClick={sign} disabled={busy}>
            {busy ? "Waiting for the wallet…" : pass ? "Sign a new pass" : "Connect wallet and sign"}
          </button>
        </div>
        {error ? <p className="form-error">{error}</p> : null}
        {pass ? (
          <>
            <div className="field">
              <label htmlFor="holder-pass">Pass, valid until {until} UTC</label>
              <textarea id="holder-pass" readOnly rows={3} value={pass} onFocus={(event) => event.currentTarget.select()} />
            </div>
            <div className="action-stack">
              <button className="button button--outline chamfer" type="button" onClick={copy}>
                <Icon name={copied ? "check" : "copy"} size={16} />{copied ? "Copied" : "Copy pass"}
              </button>
            </div>
          </>
        ) : null}
      </section>

      <section className="block">
        <div className="block__head"><h2>Use it</h2></div>
        <p className="hint">Send it with a scan as the <code>X-Holder-Pass</code> header, instead of a payment:</p>
        <pre className="sealed-view"><code>{`curl -X POST ${SCAN_API_URL}/v1/scan \\
  -H "content-type: application/json" \\
  -H "X-Holder-Pass: <your pass>" \\
  -d '{"source": "contract Vault { ... }"}'`}</code></pre>
        <p className="hint">
          Agents: the SDK makes the pass itself (<code>enclaus.holderPass()</code>, <code>enclaus.freeScan()</code>) and the MCP server has an <code>enclaus_free_scan</code> tool. If the wallet is not a holder or has no free scans left, the answer is the normal payment offer (0.10 USDG over x402) with the reason. OffRouter Studio agents cannot sign messages, so they pay per scan. Scans run on our server, not in an enclave. <a href="/docs/scan-api">Scan API docs</a>
        </p>
      </section>
    </>
  );
}

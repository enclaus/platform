"use client";
// Short on USDG for the bounty? Swap USDC on Base or Arbitrum into USDG in this same wallet on Robinhood
// Chain, through NEAR Intents (lib/topup.ts). Three steps the person sees: a quote (nothing sent), one
// USDC transfer they confirm in their wallet, then a wait until the USDG arrives. The lock is separate.
import { useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { callApi } from "@/lib/client/api";
import { errorText, sendUsdcOn } from "@/lib/client/wallet";

interface Quote {
  origin: "base" | "arbitrum";
  chainId: 8453 | 42161;
  chainName: string;
  usdc: Address;
  depositAddress: Address;
  amountIn: string;
  amountOut: string;
  timeEstimateSeconds: number | null;
  depositBy: string;
  explorer: string;
}

const units = (raw: string) => (Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function TopUp({ wallet, suggestedUsdg }: { wallet: Address; suggestedUsdg: number }) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<"base" | "arbitrum">("base");
  const [amount, setAmount] = useState(String(suggestedUsdg));
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);

  async function step(label: string, action: () => Promise<void>) {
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

  const getQuote = () => step("Asking NEAR Intents for a quote", async () => {
    setNotice(null);
    setQuote(await callApi<Quote>("/api/topup/quote", { from, amountUsdg: Number(amount) }));
  });

  const send = () => step("Confirm the USDC transfer in your wallet", async () => {
    const q = quote!;
    if (Date.parse(q.depositBy) - Date.now() < 60_000) {
      setQuote(null);
      throw new Error("That quote is about to expire. Get a new one.");
    }
    const hash = await sendUsdcOn(wallet, q.chainId, q.usdc, q.depositAddress, BigInt(q.amountIn));
    setQuote(null);
    setBusy(`Sent on ${q.chainName}. Waiting for NEAR Intents to deliver the USDG (usually under a minute)`);
    const until = Date.now() + 15 * 60_000;
    while (alive.current && Date.now() < until) {
      await sleep(5_000);
      const s = await callApi<{ status: string; deliveredTx: string | null }>(`/api/topup/status?depositAddress=${q.depositAddress}`).catch(() => null);
      if (!s) continue;
      if (s.status === "SUCCESS") {
        setNotice(`${units(q.amountOut)} USDG arrived in your wallet on Robinhood Chain. Switch your wallet back to Robinhood Chain, then approve and lock.`);
        return;
      }
      if (["REFUNDED", "FAILED", "KYT_BLOCKED"].includes(s.status)) {
        throw new Error(s.status === "REFUNDED" ? `NEAR Intents could not swap it and sent the USDC back to your wallet on ${q.chainName}, less their refund fee.` : `NEAR Intents reports ${s.status} for ${q.explorer}/tx/${hash}. Contact NEAR Intents support with that transaction.`);
      }
    }
    setNotice(`Still on its way. Your transfer: ${q.explorer}/tx/${hash}. Reload this page later; the USDG arrives in this wallet.`);
  });

  if (!open) {
    return (
      <button className="button button--ink chamfer" type="button" onClick={() => setOpen(true)}>Short on USDG? Top up from Base or Arbitrum</button>
    );
  }

  return (
    <div className="topup">
      <p className="hint">Swap USDC on Base or Arbitrum into USDG in this same wallet on Robinhood Chain, through NEAR Intents. You send one USDC transfer; their swap and delivery fee is in the amount you send, and anything unused comes back to you. Enclaus never holds the money.</p>
      <div className="topup__row">
        <div className="field">
          <label htmlFor="topup-from">From</label>
          <select id="topup-from" value={from} onChange={(e) => { setFrom(e.target.value as "base" | "arbitrum"); setQuote(null); }} disabled={busy !== null}>
            <option value="base">USDC on Base</option>
            <option value="arbitrum">USDC on Arbitrum</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="topup-amount">USDG to receive</label>
          <input id="topup-amount" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setQuote(null); }} disabled={busy !== null} />
        </div>
      </div>
      {quote ? (
        <>
          <p className="hint" role="status">Send <b>{units(quote.amountIn)} USDC</b> on {quote.chainName}, get <b>{units(quote.amountOut)} USDG</b> on Robinhood Chain{quote.timeEstimateSeconds ? `, in about ${quote.timeEstimateSeconds} s` : ""}. Send by {new Date(quote.depositBy).toLocaleTimeString()}; your wallet needs a little ETH on {quote.chainName} for gas.</p>
          <button className="button button--blue chamfer" type="button" onClick={send} disabled={busy !== null}>Send {units(quote.amountIn)} USDC on {quote.chainName}</button>
        </>
      ) : (
        <button className="button button--blue chamfer" type="button" onClick={getQuote} disabled={busy !== null}>Get a quote</button>
      )}
      {busy ? <p className="hint" role="status">{busy}…</p> : null}
      {notice ? <p className="hint" role="status">{notice}</p> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </div>
  );
}

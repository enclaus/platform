"use client";
// Sign in with the browser wallet (any EIP-1193 wallet: MetaMask, Rabby, Coinbase...). No wallet
// library: viem talks to window.ethereum directly. Signing the message costs nothing.
import { useRouter } from "next/navigation";
import { useState } from "react";
import { type Address, type EIP1193Provider, createWalletClient, custom } from "viem";
import { signInMessage } from "@/lib/auth";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** `inline`: only the sign-in button (and its error), for prompts inside a page. */
export function WalletButton({ address, inline = false, onSignedIn }: { address: Address | null; inline?: boolean; onSignedIn?: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setError(null);
    if (!window.ethereum) {
      setError("No browser wallet found. Install one (for example Rabby or MetaMask) and reload.");
      return;
    }
    setBusy(true);
    try {
      const wallet = createWalletClient({ transport: custom(window.ethereum) });
      const [account] = await wallet.requestAddresses();
      const { nonce } = await (await fetch("/api/auth/nonce", { cache: "no-store" })).json();
      const message = signInMessage({ address: account, domain: window.location.host, uri: `${window.location.origin}/app`, nonce, issuedAt: new Date() });
      const signature = await wallet.signMessage({ account, message });
      const response = await fetch("/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature }) });
      if (!response.ok) throw new Error((await response.json()).error ?? "sign-in failed");
      onSignedIn?.();
      router.refresh();
    } catch (caught) {
      const text = caught instanceof Error ? caught.message : String(caught);
      setError(/reject|denied|cancel/i.test(text) ? "Sign-in cancelled in the wallet." : text);
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.refresh();
  }

  if (inline) {
    if (address) return null;
    return (
      <div className="login-bar__action">
        <button type="button" className="button button--blue button--small chamfer" onClick={signIn} disabled={busy}>
          {busy ? "Check your wallet…" : "Sign in with wallet"}
        </button>
        {error ? <p className="wallet__error" role="alert">{error}</p> : null}
      </div>
    );
  }

  if (address) {
    return (
      <div className="wallet">
        <b>{short(address)}</b>
        Robinhood Chain
        <br />
        <button type="button" className="link-button" onClick={signOut}>Sign out</button>
      </div>
    );
  }
  return (
    <div className="wallet">
      Not signed in
      <button type="button" className="button button--blue button--small chamfer" style={{ marginTop: 8, width: "100%" }} onClick={signIn} disabled={busy}>
        {busy ? "Check your wallet…" : "Sign in with wallet"}
      </button>
      {error ? <p className="wallet__error" role="alert">{error}</p> : null}
    </div>
  );
}

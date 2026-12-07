"use client";
// The choice between the free messages (the app's own OffRouter key, signed-in wallet, a few a day) and the
// user's own key. Shared by the pre-check and the private chat. Nothing here touches a key: in free mode the
// browser still encrypts first and only the ciphertext goes to /api/chat-free.
import { useCallback, useEffect, useState } from "react";
import { WalletButton } from "./WalletButton";

export type FreeStatus =
  | { state: "loading" }
  | { state: "signed-out" }
  | { state: "off" }
  | { state: "ready"; used: number; limit: number; left: number; budgetExhausted: boolean };

export type ChatMode = "free" | "own";

export function useFreeChat(freeAllowed: boolean) {
  const [status, setStatus] = useState<FreeStatus>({ state: "loading" });
  const [choice, setChoice] = useState<ChatMode | null>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/chat-free", { cache: "no-store" });
      if (response.status === 401) return setStatus({ state: "signed-out" });
      if (!response.ok) return setStatus({ state: "off" });
      const data = await response.json();
      if (!data.enabled) return setStatus({ state: "off" });
      setStatus({ state: "ready", used: data.used, limit: data.limit, left: data.left, budgetExhausted: Boolean(data.budgetExhausted) });
    } catch {
      setStatus({ state: "off" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const freeUsable = freeAllowed && status.state === "ready" && status.left > 0 && !status.budgetExhausted;
  // Free is the default whenever it can be used; the user can always pick their own key.
  const mode: ChatMode = freeUsable && choice !== "own" ? "free" : "own";
  return { status, mode, choose: setChoice, refresh, freeUsable };
}

export function ChatAccess({ prefix, chat, freeAllowed }: { prefix: string; chat: ReturnType<typeof useFreeChat>; freeAllowed: boolean }) {
  const { status, mode, choose, refresh, freeUsable } = chat;
  if (status.state === "loading" || status.state === "off") return null;

  let freeNote: React.ReactNode;
  if (!freeAllowed) freeNote = "Free messages are for Locksley only. Pick Locksley, or use your own key for this model.";
  else if (status.state === "signed-out") freeNote = "Sign in with your wallet to get 5 free messages a day. No tokens needed.";
  else if (status.state === "ready" && status.budgetExhausted) freeNote = "Today's free messages for everyone are used up. Your own key still works.";
  else if (status.state === "ready" && status.left === 0) freeNote = "You used your 5 free messages for the last 24 hours. Your own key still works.";
  else if (status.state === "ready") freeNote = `${status.left} of ${status.limit} free messages left in the last 24 hours.`;

  return (
    <div className="field field--wide">
      <span className="label">How to pay for the call</span>
      <label className="precheck-check" htmlFor={`${prefix}-mode-free`}>
        <input id={`${prefix}-mode-free`} type="radio" name={`${prefix}-mode`} checked={mode === "free"} disabled={!freeUsable} onChange={() => choose("free")} />
        Free messages (5 a day, Locksley only)
      </label>
      <label className="precheck-check" htmlFor={`${prefix}-mode-own`}>
        <input id={`${prefix}-mode-own`} type="radio" name={`${prefix}-mode`} checked={mode === "own"} onChange={() => choose("own")} />
        My own OffRouter key
      </label>
      <p className="hint">{freeNote}</p>
      {mode === "free" ? (
        <p className="hint">
          Still encrypted in this browser before it leaves. Our server adds the app's OffRouter key and passes the encrypted message on; it cannot read the message or the answer. OffRouter's gateway sees what it always sees (model, sizes, token counts, our key as the payer).
        </p>
      ) : null}
      {status.state === "signed-out" && freeAllowed ? <WalletButton address={null} inline onSignedIn={() => void refresh()} /> : null}
    </div>
  );
}

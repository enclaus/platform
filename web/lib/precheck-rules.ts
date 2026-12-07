// Pure rules for the private pre-check page: the user's OffRouter key handling, context and price
// figures, the default question. No network, no React, so they are unit-tested.
import type { ChatMessage } from "./offrouter-e2ee";

export const DEFAULT_QUESTION = "What could break this contract, and how? List the most serious problems first and say how an attacker would use each one.";

/** Locksley's context is 32,768 tokens. About 90,000 characters of Solidity is close to the limit. */
export const CONTEXT_WARN_CHARS = 90_000;
export const DEFAULT_MAX_TOKENS = 4096;

const SYSTEM_PROMPT =
  "You review Solidity smart contracts. Answer the user's question about the contract below. Be concrete, name the functions involved, and say plainly when you are unsure. You cannot run code, so never claim an exploit was tested.";

export function buildMessages(source: string, question: string): ChatMessage[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${question.trim()}\n\n\`\`\`solidity\n${source.trim()}\n\`\`\`` },
  ];
}

export function contextWarning(characters: number): string | null {
  return characters > CONTEXT_WARN_CHARS
    ? `This is about ${characters.toLocaleString("en-US")} characters. Locksley reads at most 32,768 tokens (roughly 90,000 characters of Solidity), so the call may be refused or cut. Paste fewer files.`
    : null;
}

/** Price per million tokens as shown on the page: "$0.36", "$1.80". Floats from the API are rounded. */
export const formatPrice = (usdPerMtok: number) => `$${usdPerMtok.toFixed(2)}`;

/** Upper bound for one call: about 3 characters per token on the way in, the full answer budget on the way out. */
export function estimateMaxCostUsd(characters: number, maxTokens: number, inputUsdPerMtok: number, outputUsdPerMtok: number): number {
  return (Math.ceil(characters / 3) * inputUsdPerMtok + maxTokens * outputUsdPerMtok) / 1_000_000;
}

export const formatCost = (usd: number) => (usd < 0.01 ? `under $0.01` : `about $${usd.toFixed(2)}`);

// ---------- The OffRouter key: browser storage only ----------

export const KEY_STORAGE_NAME = "enclaus.precheck.offrouter-key";

/** The two browser stores, passed in so tests can use fakes. */
export interface KeyStores {
  session: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  local: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

export const keyLooksValid = (key: string) => /^off_sk_[A-Za-z0-9_-]{8,}$/.test(key.trim());

const attempt = <T>(action: () => T, fallback: T): T => {
  try {
    return action();
  } catch {
    return fallback; // storage can throw in private windows or when blocked
  }
};

/** session by default; local only when the user ticked "remember". Nothing else ever stores the key. */
export function saveKey(stores: KeyStores, key: string, remember: boolean): void {
  const trimmed = key.trim();
  forgetKey(stores);
  attempt(() => (remember ? stores.local : stores.session).setItem(KEY_STORAGE_NAME, trimmed), undefined);
}

export function loadKey(stores: KeyStores): { key: string; remembered: boolean } | null {
  const fromSession = attempt(() => stores.session.getItem(KEY_STORAGE_NAME), null);
  if (fromSession) return { key: fromSession, remembered: false };
  const fromLocal = attempt(() => stores.local.getItem(KEY_STORAGE_NAME), null);
  return fromLocal ? { key: fromLocal, remembered: true } : null;
}

export function forgetKey(stores: KeyStores): void {
  attempt(() => stores.session.removeItem(KEY_STORAGE_NAME), undefined);
  attempt(() => stores.local.removeItem(KEY_STORAGE_NAME), undefined);
}

// ---------- Private chat (several models) ----------

/** What a model's encryption is, in words that never promise more than OffRouter reports. */
export function encryptionLabel(version: 2 | 3): string {
  return version === 3 ? "E2EE v3, post-quantum (X-Wing)" : "E2EE v2, not post-quantum";
}

export function encryptionNote(version: 2 | 3): string {
  return version === 3
    ? "Locksley runs in OffRouter's own enclave. Your messages are encrypted to a key that enclave attests (X-Wing: ML-KEM-768 and X25519)."
    : "The key your messages are encrypted to is held by an attested gateway enclave (Intel TDX). What happens after that, between the gateway and the model's GPU host, is OffRouter's design and is not checked by this page.";
}

/** About 2.75 characters of Solidity or prose-like text per token; warn near the model's context. */
export function contextWarningFor(characters: number, contextTokens: number): string | null {
  const limit = Math.floor(contextTokens * 2.75);
  return characters > limit
    ? `This conversation is about ${characters.toLocaleString("en-US")} characters. This model reads at most ${contextTokens.toLocaleString("en-US")} tokens (roughly ${limit.toLocaleString("en-US")} characters), so the call may be refused or cut. Start a new chat or paste less.`
    : null;
}

export interface TurnMessage {
  role: "user" | "assistant";
  content: string;
}

/** The whole conversation goes with every call: each message is encrypted again, nothing is stored anywhere. */
export const historyCharacters = (history: TurnMessage[]) => history.reduce((sum, message) => sum + message.content.length, 0);

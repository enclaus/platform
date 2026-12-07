// OffRouter E2EE v3 (Locksley, X-Wing) behind a narrow interface, so the implementation can be swapped.
// Everything here runs in the browser. Nothing in this file talks to an Enclaus server.
//
// The crypto and the attestation check come from OffRouter's own client files (e2ee.js, verify.js).
// They have no visible license, so they are not in the repo and not hot-linked: the loader fetches
// them from OUR origin (/vendor/offrouter/, a git-ignored folder) and runs them only if their sha256
// equals the pin in offrouter-pins.json. If they are missing or differ, nothing is sent.
import pins from "./offrouter-pins.json";

export const API_BASE = "https://offrouter.org/v1";
export const MODEL_ID = "locksley-27b";
export const MODEL_LABEL = "E2EE v3, post-quantum (X-Wing)";
/** The chat page offers these (user's choice 2026-12-04: three or four). Prices and versions come from the live catalog. */
export const CHAT_MODEL_IDS = ["locksley-27b", "gpt-oss-120b", "deepseek-v4.1-flash", "glm-5.3-flash"] as const;
export const VENDOR_BASE = "/vendor/offrouter";

// ---------- Narrow interface ----------

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 3 = Locksley (X-Wing, own enclave). 2 = the other models (X25519 or secp256k1, to an attested gateway enclave). */
export type E2eeVersion = 2 | 3;

export interface ModelInfo {
  id: string;
  version: E2eeVersion;
  /** Where OffRouter says the model runs ("OffRouter enclave", "Phala GPU TEE", ...). */
  runsIn: string;
  contextTokens: number;
  inputUsdPerMtok: number;
  outputUsdPerMtok: number;
  /** The model's name inside the enclave (`e2ee.model` in GET /v1/models). */
  e2eeName: string;
}

export interface Attested {
  version: E2eeVersion;
  keyId: string;
  publicKey: string;
  algo: string;
  model: string;
  /** What the OffRouter verifier code (pinned) confirmed. */
  signer: string;
  checkedAt: number;
}

export type VerifyResult = { ok: true; attested: Attested } | { ok: false; why: string };

export interface PrivateChat {
  loadModelInfo(signal?: AbortSignal): Promise<ModelInfo>;
  /** The curated chat models OffRouter currently lists with E2EE v2 or v3, in CHAT_MODEL_IDS order. */
  loadCatalog(signal?: AbortSignal): Promise<ModelInfo[]>;
  /** Fetches a fresh report with our own nonce and verifies it in the browser. */
  verify(model: ModelInfo, signal?: AbortSignal): Promise<VerifyResult>;
  /** Encrypts, sends, decrypts chunk by chunk. Throws StaleKeyError on 409 e2ee_stale_key. */
  ask(request: AskRequest): AsyncGenerator<string>;
}

export interface AskRequest {
  /** The user's own OffRouter key. Ignored (and may be empty) when `free` is set. */
  apiKey: string;
  /** Send through the app's own endpoint, which adds the app's key. Nothing readable passes: the body is already encrypted. */
  free?: boolean;
  attested: Attested;
  model: ModelInfo;
  messages: ChatMessage[];
  maxTokens: number;
  signal?: AbortSignal;
}

export class StaleKeyError extends Error {
  constructor() {
    super("The enclave was redeployed (e2ee_stale_key).");
  }
}

/** A failure we can show as is: it never contains the key or any of the prompt. */
export class PrecheckError extends Error {}

// ---------- Pure helpers (unit-tested) ----------

export const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", view as BufferSource)));
}

/** True only if the bytes hash to exactly the pinned value. */
export async function matchesPin(bytes: ArrayBuffer | Uint8Array, expectedSha256: string): Promise<boolean> {
  return (await sha256Hex(bytes)) === expectedSha256.toLowerCase();
}

export const freshNonce = () => hex(crypto.getRandomValues(new Uint8Array(32)));

/** First 8 hex characters and the last 4, for showing a key_id. */
export const shortKeyId = (keyId: string) => (keyId.length > 16 ? `${keyId.slice(0, 8)}…${keyId.slice(-4)}` : keyId);

/** Header names of an OffRouter E2EE v3 request (the five from the docs, plus Authorization). */
export const V3_HEADER_NAMES = ["X-E2EE-Version", "X-Model-Pub-Key", "X-E2EE-Encap", "X-E2EE-Nonce", "X-E2EE-Timestamp"] as const;

export function buildRequestBody(model: string, messages: ChatMessage[], maxTokens: number) {
  // tools and logprobs are never added: an encrypted Locksley call cannot carry them.
  return { model, messages, max_tokens: maxTokens, stream: true };
}

/** The key goes into the Authorization header only: never the URL, never the body. */
export function buildRequestHeaders(apiKey: string, e2eeHeaders: Record<string, string>): Record<string, string> {
  return { "content-type": "application/json", accept: "text/event-stream, application/json", authorization: `Bearer ${apiKey}`, ...e2eeHeaders };
}

/** Removes the key from any text that could reach the screen. */
export function redactKey(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[key removed]") : text;
}

/** Where the free tier goes: the app's own endpoint, same origin. */
export const FREE_CHAT_PATH = "/api/chat-free";

/** The app's own error texts are plain sentences meant for the page; show them as they are. */
export function describeFreeError(status: number, bodyText: string): string {
  try {
    const message = JSON.parse(bodyText)?.error;
    if (typeof message === "string" && message) return message.slice(0, 240);
  } catch {
    // not JSON
  }
  return status === 401 ? "Sign in with your wallet to use the free messages." : `Free chat answered ${status}.`;
}

export function describeHttpError(status: number, bodyText: string, apiKey: string): string {
  let code = "";
  let message = "";
  try {
    const parsed = JSON.parse(bodyText);
    code = String(parsed?.error?.code ?? parsed?.code ?? "");
    message = String(parsed?.error?.message ?? parsed?.message ?? "");
  } catch {
    // not JSON: fall through to the status text
  }
  if (status === 401 || status === 403) return "OffRouter did not accept this key. Check that you pasted the whole off_sk_ key.";
  if (status === 402) return "The key has no balance left for this call. Top it up at OffRouter, then try again.";
  if (status === 429) return "OffRouter is rate limiting this key. Wait a moment and try again.";
  const detail = redactKey(message || code, apiKey).slice(0, 240);
  return `OffRouter answered ${status}${detail ? `: ${detail}` : "."}`;
}

/** Yields the `data:` payload of each server-sent event, in order. Event names are ignored. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (data.length) yield data.join("\n");
    }
  }
}

// ---------- Vendor loading (browser only) ----------

interface E2eeModule {
  chooseKey(keys: unknown): { algo: string; public_key: string; key_id?: string } | null;
  encryptRequest(
    body: Record<string, unknown>,
    options: { key: { algo: string; public_key: string; key_id?: string }; model: string },
  ): Promise<{
    body: Record<string, unknown>;
    headers: Record<string, string>;
    applied(headers: Headers): boolean;
    decryptChunk(chunk: unknown): Promise<{ choices?: { delta?: { content?: string } }[] }>;
    decryptCompletion(completion: unknown): Promise<{ choices?: { message?: { content?: string } }[] }>;
  }>;
}

interface VerifyModule {
  attestedKeys(
    report: unknown,
    nonce: string,
  ): Promise<{ ok: true; keys: { algo: string; public_key: string; key_id?: string }[] } | { ok: false; why: string }>;
  attestedHybridKey(
    report: unknown,
    nonce: string,
  ): Promise<{ ok: true; key: { key_id: string; algo: string; public_key: string; model: string }; signer: string } | { ok: false; why: string }>;
}

export class VendorUnavailableError extends PrecheckError {}

const loaded = new Map<string, Promise<unknown>>();

/** Fetches a pinned client file from our own origin, checks its hash, and imports exactly those bytes. */
export async function loadPinned<T>(file: "e2ee.js" | "verify.js", fetcher: typeof fetch = fetch): Promise<T> {
  const cached = loaded.get(file);
  if (cached) return cached as Promise<T>;
  const attempt = (async () => {
    let response: Response;
    try {
      response = await fetcher(`${VENDOR_BASE}/${file}`, { cache: "no-store", referrerPolicy: "no-referrer" });
    } catch {
      throw new VendorUnavailableError(`The client code for the check (${file}) could not be loaded.`);
    }
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || type.includes("text/html")) {
      throw new VendorUnavailableError(`The client code for the check (${file}) is not installed on this server.`);
    }
    const bytes = await response.arrayBuffer();
    if (!(await matchesPin(bytes, pins[file]))) {
      throw new VendorUnavailableError(`The client code (${file}) does not match the pinned hash, so it was not run.`);
    }
    // Run the bytes we hashed, not a second download.
    const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
    try {
      return (await import(/* webpackIgnore: true */ url)) as T;
    } finally {
      URL.revokeObjectURL(url);
    }
  })();
  loaded.set(file, attempt);
  attempt.catch(() => loaded.delete(file));
  return attempt;
}

// ---------- The OffRouter implementation ----------

async function getJson(url: string, signal?: AbortSignal): Promise<any> {
  const response = await fetch(url, { signal, cache: "no-store", referrerPolicy: "no-referrer" });
  if (!response.ok) throw new PrecheckError(`OffRouter answered ${response.status} for ${new URL(url).pathname}.`);
  return response.json();
}

/** Reads one catalog entry. Returns null unless it is a chat model with E2EE version 2 or 3. */
export function parseModelEntry(entry: any): ModelInfo | null {
  const version = entry?.e2ee?.version === "3" ? 3 : entry?.e2ee?.version === "2" ? 2 : null;
  if (!version || entry.type !== "chat" || typeof entry.e2ee?.model !== "string") return null;
  return {
    id: String(entry.id),
    version,
    runsIn: String(entry.runs_in ?? ""),
    contextTokens: Number(entry.context_length),
    inputUsdPerMtok: Number(entry.input_usdc_per_mtok),
    outputUsdPerMtok: Number(entry.output_usdc_per_mtok),
    e2eeName: entry.e2ee.model,
  };
}

export const offrouterChat: PrivateChat = {
  async loadModelInfo(signal) {
    const catalog = await getJson(`${API_BASE}/models`, signal);
    const entry = (catalog.data ?? catalog).find((m: { id: string }) => m.id === MODEL_ID);
    if (!entry) throw new PrecheckError("OffRouter does not list this model right now.");
    const info = parseModelEntry(entry);
    if (!info || info.version !== 3) throw new PrecheckError("OffRouter no longer lists this model as E2EE v3, so nothing will be sent.");
    return info;
  },

  async loadCatalog(signal) {
    const catalog = await getJson(`${API_BASE}/models`, signal);
    const entries: any[] = catalog.data ?? catalog;
    return CHAT_MODEL_IDS.map((id) => parseModelEntry(entries.find((m) => m.id === id))).filter((m): m is ModelInfo => m !== null);
  },

  async verify(model, signal) {
    try {
      const verifier = await loadPinned<VerifyModule>("verify.js");
      const nonce = freshNonce();
      if (model.version === 2) {
        // E2EE v2: one attested gateway enclave holds the key for every v2 model.
        const report = await getJson(`${API_BASE}/private/attestation?nonce=${nonce}`, signal);
        const checked = await verifier.attestedKeys(report, nonce);
        if (!checked.ok) return { ok: false, why: checked.why };
        const lib = await loadPinned<E2eeModule>("e2ee.js");
        const key = lib.chooseKey(checked.keys);
        if (!key) return { ok: false, why: "The enclave offers no encryption key this browser can use." };
        const keyBytes = Uint8Array.from(key.public_key.match(/../g)!.map((pair) => parseInt(pair, 16)));
        return {
          ok: true,
          attested: { version: 2, keyId: (await sha256Hex(keyBytes)).slice(0, 64), publicKey: key.public_key, algo: key.algo, model: model.e2eeName, signer: "", checkedAt: Date.now() },
        };
      }
      const report = await getJson(`${API_BASE}/private/attestation?model=${model.id}&nonce=${nonce}`, signal);
      const result = await verifier.attestedHybridKey(report, nonce);
      if (!result.ok) return { ok: false, why: result.why };
      if (result.key.model !== model.e2eeName) return { ok: false, why: "The attested key is for a different model than the one requested." };
      // Cheap second look at what the verifier already checked: key_id is the sha256 of the 1216-byte key.
      const keyBytes = Uint8Array.from(result.key.public_key.match(/../g)!.map((pair) => parseInt(pair, 16)));
      if (keyBytes.length !== 1216 || (await sha256Hex(keyBytes)) !== result.key.key_id.toLowerCase()) {
        return { ok: false, why: "The key_id is not the sha256 of a 1216-byte X-Wing key." };
      }
      return {
        ok: true,
        attested: { version: 3, keyId: result.key.key_id, publicKey: result.key.public_key, algo: result.key.algo, model: result.key.model, signer: result.signer, checkedAt: Date.now() },
      };
    } catch (caught) {
      if (caught instanceof VendorUnavailableError) return { ok: false, why: caught.message };
      if (caught instanceof DOMException && caught.name === "AbortError") throw caught;
      return { ok: false, why: `The check could not finish: ${caught instanceof Error ? caught.message : String(caught)}` };
    }
  },

  async *ask({ apiKey, free, attested, model, messages, maxTokens, signal }) {
    const e2ee = await loadPinned<E2eeModule>("e2ee.js");
    const session = await e2ee.encryptRequest(buildRequestBody(model.id, messages, maxTokens), {
      key: attested.version === 3 ? { algo: attested.algo, public_key: attested.publicKey, key_id: attested.keyId } : { algo: attested.algo, public_key: attested.publicKey },
      model: model.e2eeName,
    });
    const response = await fetch(free ? FREE_CHAT_PATH : `${API_BASE}/chat/completions`, {
      method: "POST",
      headers: free ? { "content-type": "application/json", accept: "text/event-stream, application/json", ...session.headers } : buildRequestHeaders(apiKey, session.headers),
      body: JSON.stringify(session.body),
      signal,
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 409 && /e2ee_stale_key/.test(text)) throw new StaleKeyError();
      throw new PrecheckError(free ? describeFreeError(response.status, text) : describeHttpError(response.status, text, apiKey));
    }
    // An answer the enclave did not encrypt for this request is never shown.
    if (!session.applied(response.headers)) throw new PrecheckError("OffRouter did not encrypt the answer, so it was not shown.");

    if (response.body && (response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      for await (const data of sseData(response.body)) {
        if (data === "[DONE]") continue;
        let chunk: unknown;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        const opened = await session.decryptChunk(chunk);
        const delta = opened.choices?.[0]?.delta?.content;
        if (delta) yield delta;
      }
      return;
    }
    const opened = await session.decryptCompletion(await response.json());
    const text = opened.choices?.[0]?.message?.content;
    if (text) yield text;
  },
};

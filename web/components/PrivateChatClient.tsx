"use client";
// Private chat with a few OffRouter models. Every message is encrypted in this browser before it leaves;
// the OffRouter key lives only in this browser's storage and goes only to offrouter.org. The conversation
// exists in this tab's memory only. With the free messages (Locksley only) the browser still encrypts, and only the
// ciphertext goes to /api/chat-free, which adds the app's own key.
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ChatAccess, useFreeChat } from "./FreeChatMode";
import { Icon } from "./Icon";
import { KestrelScan } from "./KestrelScan";
import {
  type Attested,
  type E2eeVersion,
  type ModelInfo,
  PrecheckError,
  StaleKeyError,
  offrouterChat,
  redactKey,
  shortKeyId,
} from "@/lib/offrouter-e2ee";
import {
  DEFAULT_MAX_TOKENS,
  type TurnMessage,
  contextWarningFor,
  encryptionLabel,
  encryptionNote,
  estimateMaxCostUsd,
  forgetKey,
  formatCost,
  formatPrice,
  historyCharacters,
  keyLooksValid,
  loadKey,
  saveKey,
} from "@/lib/precheck-rules";
import { PREFILL_MAX_CHARS, extractSolidity, writePrefill } from "@/lib/task-prefill";

type Verification =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; attested: Attested }
  | { state: "failed"; why: string };

interface ChatEntry extends TurnMessage {
  modelId?: string;
  version?: E2eeVersion;
}

const ATTESTATION_MAX_AGE_MS = 15 * 60 * 1000;
const stores = () => ({ session: window.sessionStorage, local: window.localStorage });

export function PrivateChatClient() {
  const router = useRouter();
  const [catalog, setCatalog] = useState<ModelInfo[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("locksley-27b");
  const [history, setHistory] = useState<ChatEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [remember, setRemember] = useState(false);
  const [verification, setVerification] = useState<Verification>({ state: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // One attestation per encryption version: the v2 models share one gateway key, Locksley has its own.
  const attestedRef = useRef<Partial<Record<E2eeVersion, Attested>>>({});
  const abortRef = useRef<AbortController | null>(null);

  const model = catalog?.find((m) => m.id === modelId) ?? null;
  // The free messages are for Locksley only (the app's key is not spent on the dearer models).
  const freeAllowed = model?.id === "locksley-27b";
  const free = useFreeChat(freeAllowed);
  const useFree = free.mode === "free";

  useEffect(() => {
    try {
      const saved = loadKey(stores());
      if (saved) {
        setApiKey(saved.key);
        setRemember(saved.remembered);
      }
    } catch {
      // storage blocked: the key stays in memory only
    }
    const controller = new AbortController();
    offrouterChat
      .loadCatalog(controller.signal)
      .then((models) => {
        setCatalog(models);
        if (models.length && !models.some((m) => m.id === "locksley-27b")) setModelId(models[0].id);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setCatalogError(caught instanceof Error ? caught.message : "Could not read the model list.");
      });
    return () => controller.abort();
  }, []);

  function persistKey(value: string, rememberIt: boolean) {
    try {
      if (keyLooksValid(value)) saveKey(stores(), value, rememberIt);
      else forgetKey(stores());
    } catch {
      // storage blocked
    }
  }

  async function ensureAttested(info: ModelInfo, signal: AbortSignal, force: boolean): Promise<Attested | null> {
    const cached = attestedRef.current[info.version];
    if (!force && cached && Date.now() - cached.checkedAt < ATTESTATION_MAX_AGE_MS) {
      setVerification({ state: "ok", attested: cached });
      return cached;
    }
    setVerification({ state: "checking" });
    const result = await offrouterChat.verify(info, signal);
    if (!result.ok) {
      delete attestedRef.current[info.version];
      setVerification({ state: "failed", why: result.why });
      return null;
    }
    attestedRef.current[info.version] = result.attested;
    setVerification({ state: "ok", attested: result.attested });
    return result.attested;
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNote(null);
    const key = apiKey.trim();
    const text = draft.trim();
    if (!model) return setError("The model list is not loaded yet.");
    if (!useFree && !keyLooksValid(key)) return setError("Paste your OffRouter key (it starts with off_sk_).");
    if (!text) return setError("Write a message first.");

    if (!useFree) persistKey(key, remember);
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    const asked: ChatEntry[] = [...history, { role: "user", content: text }];
    try {
      let attested = await ensureAttested(model, controller.signal, false);
      if (!attested) return; // not verified: nothing is sent, the draft stays
      setHistory([...asked, { role: "assistant", content: "", modelId: model.id, version: model.version }]);
      setDraft("");
      const messages = asked.map(({ role, content }) => ({ role, content }));
      for (let round = 0; ; round++) {
        try {
          for await (const piece of offrouterChat.ask({ apiKey: key, free: useFree, attested, model, messages, maxTokens: DEFAULT_MAX_TOKENS, signal: controller.signal })) {
            setHistory((current) => {
              const copy = [...current];
              const last = copy[copy.length - 1];
              copy[copy.length - 1] = { ...last, content: last.content + piece };
              return copy;
            });
          }
          break;
        } catch (caught) {
          if (!(caught instanceof StaleKeyError) || round > 0) throw caught;
          setNote("The enclave key was out of date. Fetched a fresh attestation, verified it, and retried once.");
          attested = await ensureAttested(model, controller.signal, true);
          if (!attested) return;
        }
      }
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") setNote("Stopped.");
      else if (caught instanceof PrecheckError) setError(caught.message);
      else setError(redactKey(caught instanceof Error ? caught.message : "Something went wrong.", key));
      // Keep the question in the box if nothing came back for it.
      setHistory((current) => (current.length && current[current.length - 1].role === "assistant" && current[current.length - 1].content === "" ? current.slice(0, -2) : current));
      setDraft((current) => current || text);
    } finally {
      setBusy(false);
      abortRef.current = null;
      if (useFree) void free.refresh();
    }
  }

  function newChat() {
    abortRef.current?.abort();
    setHistory([]);
    setDraft("");
    setError(null);
    setNote(null);
  }

  function forget() {
    try {
      forgetKey(stores());
    } catch {
      // storage blocked
    }
    setApiKey("");
    setRemember(false);
  }

  /** Opens the sealed task form with the Solidity in one of your messages. It travels through this tab's storage, never through a server. */
  function postAsTask(contract: string) {
    setError(null);
    try {
      const result = writePrefill(window.sessionStorage, contract, "chat");
      if (result === "too-long") return setError(`A task takes at most ${PREFILL_MAX_CHARS.toLocaleString("en-US")} characters of source.`);
      if (result !== "ok") return;
    } catch {
      return setError("This browser blocks the storage the hand-off needs. Copy the contract into the task form yourself.");
    }
    router.push("/app/post");
  }

  const characters = historyCharacters(history) + draft.length;
  const warning = model ? contextWarningFor(characters, model.contextTokens) : null;
  const cost = model ? estimateMaxCostUsd(characters, DEFAULT_MAX_TOKENS, model.inputUsdPerMtok, model.outputUsdPerMtok) : null;
  const nameOf = (id?: string) => catalog?.find((m) => m.id === id)?.id ?? id ?? "";

  return (
    <form onSubmit={send}>
      <section className="block">
        <div className="block__head"><h2>Model</h2></div>
        <div className="fields">
          <div className="field">
            <label htmlFor="chat-model">Model</label>
            <select id="chat-model" value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={!catalog || busy}>
              {(catalog ?? []).map((m) => (
                <option key={m.id} value={m.id}>{m.id} · {encryptionLabel(m.version)}</option>
              ))}
            </select>
          </div>
        </div>
        {model ? (
          <>
            <div className="precheck-model" style={{ marginTop: "var(--space-3)" }}>
              <span className="precheck-tag"><Icon name="lock" size={16} />{model.id} · {encryptionLabel(model.version)}</span>
            </div>
            <p className="hint">{encryptionNote(model.version)}</p>
            <p className="hint">
              Context {model.contextTokens.toLocaleString("en-US")} tokens. Price per million tokens: {formatPrice(model.inputUsdPerMtok)} in, {formatPrice(model.outputUsdPerMtok)} out. Runs in: {model.runsIn || "not stated"}.
            </p>
          </>
        ) : (
          <p className="hint">{catalogError ?? "Reading the model list from OffRouter…"}</p>
        )}
      </section>

      <section className="block">
        <div className="block__head"><h2>Chat</h2>{history.length ? <span>{history.length} messages, kept in this tab only</span> : null}</div>
        {history.length ? (
          <div className="action-stack" aria-live="polite">
            {history.map((entry, index) => (
              <div key={index}>
                {entry.role === "assistant" ? (
                  <div className="precheck-model">
                    <span className="precheck-tag">{nameOf(entry.modelId)} · {entry.version ? encryptionLabel(entry.version) : ""}</span>
                    <span className="precheck-tag precheck-tag--opinion">AI answer, can be wrong</span>
                  </div>
                ) : (
                  <div className="precheck-model"><span className="precheck-tag">You</span></div>
                )}
                <pre className="sealed-view">{entry.content || "Waiting for the enclave…"}</pre>
                {entry.role === "user" && extractSolidity(entry.content) ? (
                  <div className="precheck-actions" style={{ marginTop: "var(--space-3)" }}>
                    <button className="button button--outline chamfer" type="button" onClick={() => postAsTask(extractSolidity(entry.content) ?? "")} disabled={busy}>Post this contract as a task</button>
                  </div>
                ) : null}
                {entry.role === "user" && extractSolidity(entry.content) ? (
                  <div style={{ marginTop: "var(--space-3)" }}>
                    <KestrelScan source={extractSolidity(entry.content) ?? ""} onPostAsTask={() => postAsTask(extractSolidity(entry.content) ?? "")} />
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <p className="hint">Nothing yet. The conversation is not stored anywhere: closing the tab erases it.</p>
        )}

        <div className="fields" style={{ marginTop: "var(--space-4)" }}>
          <div className="field field--wide">
            <label htmlFor="chat-message">Message</label>
            <textarea id="chat-message" value={draft} onChange={(e) => setDraft(e.target.value)} rows={5} spellCheck={false} placeholder="Ask anything. Paste code if you like." />
            {warning ? <p className="form-error" role="status">{warning}</p> : null}
          </div>
          <ChatAccess prefix="chat" chat={free} freeAllowed={freeAllowed} />
          {!useFree ? (
          <div className="field field--wide">
            <label htmlFor="chat-key">Your OffRouter key</label>
            <input id="chat-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="off_sk_..." aria-invalid={apiKey !== "" && !keyLooksValid(apiKey)} />
            <p className="hint">Prepaid key from offrouter.org. It stays in this browser (this tab only, unless you tick the box) and is sent only to offrouter.org. We never receive it.</p>
            <label className="precheck-check" htmlFor="chat-remember">
              <input id="chat-remember" type="checkbox" checked={remember} onChange={(e) => { setRemember(e.target.checked); if (keyLooksValid(apiKey)) persistKey(apiKey, e.target.checked); }} />
              Remember the key on this device (local storage)
            </label>
          </div>
          ) : null}
        </div>

        <div className="precheck-actions" style={{ marginTop: "var(--space-4)" }}>
          <button className="button button--blue chamfer" type="submit" disabled={busy || !model}>{busy ? "Working…" : "Verify the enclave and send"}</button>
          {busy ? <button className="button button--outline chamfer" type="button" onClick={() => abortRef.current?.abort()}>Stop</button> : null}
          {history.length ? <button className="button button--outline chamfer" type="button" onClick={newChat}>New chat</button> : null}
          {apiKey && !useFree ? <button className="button button--outline chamfer" type="button" onClick={forget} disabled={busy}>Forget the key</button> : null}
        </div>
        <p className="hint" style={{ marginTop: "var(--space-3)" }}>
          {cost !== null ? `This call: ${formatCost(cost)} at most, counting the whole conversation. Pressing send loads the enclave verifier (1.4 MB).` : null}
        </p>

        {verification.state === "checking" ? <div className="precheck-verify" role="status"><p>Checking the enclave's attestation in your browser…</p></div> : null}
        {verification.state === "ok" ? (
          <div className="precheck-verify precheck-verify--ok" role="status">
            <Icon name="check" size={16} />
            <p>
              <strong>Verified</strong> · key_id <code>{shortKeyId(verification.attested.keyId)}</code> ({encryptionLabel(verification.attested.version)}). OffRouter's verifier code (pinned by hash) checked the Intel quote{verification.attested.version === 3 ? "s, the same measurements in both, and that key_id is the sha256 of the key" : " and the key set it vouches for"}. Messages are encrypted to that key.
            </p>
          </div>
        ) : null}
        {verification.state === "failed" ? (
          <div className="precheck-verify precheck-verify--fail" role="alert">
            <Icon name="x" size={16} />
            <p><strong>Not verified.</strong> Nothing was sent. {verification.why}</p>
          </div>
        ) : null}
        {note ? <p className="hint" role="status">{note}</p> : null}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </section>

      <section className="block">
        <div className="block__head"><h2>What this does and does not hide</h2></div>
        <ul className="precheck-facts">
          <li><strong>Hidden from the gateway and from us:</strong> your messages and the answers. They are encrypted in this browser and decrypted here.</li>
          <li><strong>OffRouter's gateway still sees:</strong> the model, max_tokens and other settings, the length of each message, token counts, your IP address and who paid.</li>
          <li><strong>Two kinds of encryption.</strong> Only Locksley is E2EE v3 (post-quantum). The other models use E2EE v2, which is not post-quantum, and the key is held by a gateway enclave instead of the model's own host.</li>
          <li><strong>The check itself</strong> contacts Intel's attestation service and other hosted collateral services, so those see that a check happened.</li>
          <li><strong>Limits:</strong> encrypted calls cannot use tools, logprobs or live lookups. Models can be wrong; this is not a checked exploit.</li>
        </ul>
      </section>
    </form>
  );
}

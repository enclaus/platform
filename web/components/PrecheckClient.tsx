"use client";
// Private pre-check: encrypt a question about a contract in the browser to OffRouter's attested
// Locksley enclave (E2EE v3), decrypt the answer here. The OffRouter key lives only in this browser's
// storage and is sent only to offrouter.org as a Bearer header. With the free messages the browser still encrypts,
// and only the ciphertext goes to /api/chat-free, which adds the app's own key.
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ChatAccess, useFreeChat } from "./FreeChatMode";
import { Icon } from "./Icon";
import { KestrelScan } from "./KestrelScan";
import {
  type Attested,
  type ModelInfo,
  MODEL_LABEL,
  PrecheckError,
  StaleKeyError,
  offrouterChat,
  redactKey,
  shortKeyId,
} from "@/lib/offrouter-e2ee";
import {
  CONTEXT_WARN_CHARS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_QUESTION,
  buildMessages,
  contextWarning,
  estimateMaxCostUsd,
  formatCost,
  formatPrice,
  forgetKey,
  keyLooksValid,
  loadKey,
  saveKey,
} from "@/lib/precheck-rules";
import { PREFILL_MAX_CHARS, writePrefill } from "@/lib/task-prefill";

type Verification =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; attested: Attested }
  | { state: "failed"; why: string };

/** A verified key is reused for a while; a 409 or this age triggers a fresh attestation. */
const ATTESTATION_MAX_AGE_MS = 15 * 60 * 1000;

const stores = () => ({ session: window.sessionStorage, local: window.localStorage });

export function PrecheckClient() {
  const router = useRouter();
  const [source, setSource] = useState("");
  const [question, setQuestion] = useState(DEFAULT_QUESTION);
  const [apiKey, setApiKey] = useState("");
  const [remember, setRemember] = useState(false);
  const [model, setModel] = useState<ModelInfo | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [verification, setVerification] = useState<Verification>({ state: "idle" });
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const free = useFreeChat(true);
  const useFree = free.mode === "free";
  const attestedRef = useRef<Attested | null>(null);
  const abortRef = useRef<AbortController | null>(null);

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
      .loadModelInfo(controller.signal)
      .then(setModel)
      .catch((caught) => {
        if (!controller.signal.aborted) setModelError(caught instanceof Error ? caught.message : "Could not read the price.");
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
    const cached = attestedRef.current;
    if (!force && cached && Date.now() - cached.checkedAt < ATTESTATION_MAX_AGE_MS) return cached;
    setVerification({ state: "checking" });
    const result = await offrouterChat.verify(info, signal);
    if (!result.ok) {
      attestedRef.current = null;
      setVerification({ state: "failed", why: result.why });
      return null;
    }
    attestedRef.current = result.attested;
    setVerification({ state: "ok", attested: result.attested });
    return result.attested;
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNote(null);
    const key = apiKey.trim();
    if (!useFree && !keyLooksValid(key)) return setError("Paste your OffRouter key (it starts with off_sk_).");
    if (!source.trim()) return setError("Paste a contract first.");
    if (!question.trim()) return setError("Write a question first.");

    if (!useFree) persistKey(key, remember);
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setAnswer("");
    try {
      const info = model ?? (await offrouterChat.loadModelInfo(controller.signal));
      setModel(info);
      let attested = await ensureAttested(info, controller.signal, false);
      if (!attested) return; // not verified: nothing is sent
      const messages = buildMessages(source, question);
      for (let round = 0; ; round++) {
        try {
          for await (const piece of offrouterChat.ask({ apiKey: key, free: useFree, attested, model: info, messages, maxTokens: DEFAULT_MAX_TOKENS, signal: controller.signal })) {
            setAnswer((current) => current + piece);
          }
          break;
        } catch (caught) {
          if (!(caught instanceof StaleKeyError) || round > 0) throw caught;
          // The enclave was redeployed: fetch and verify a fresh attestation, then retry once.
          setNote("The enclave key was out of date. Fetched a fresh attestation, verified it, and retried once.");
          attested = await ensureAttested(info, controller.signal, true);
          if (!attested) return;
        }
      }
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") setNote("Stopped.");
      else if (caught instanceof PrecheckError) setError(caught.message);
      else setError(redactKey(caught instanceof Error ? caught.message : "Something went wrong.", key));
    } finally {
      setBusy(false);
      abortRef.current = null;
      if (useFree) void free.refresh();
    }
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

  /** Opens the sealed task form with this contract. It travels through this tab's storage, never through a server. */
  function postAsTask() {
    setError(null);
    try {
      const result = writePrefill(window.sessionStorage, source, "precheck");
      if (result === "empty") return setError("Paste a contract first.");
      if (result === "too-long") return setError(`A task takes at most ${PREFILL_MAX_CHARS.toLocaleString("en-US")} characters of source.`);
    } catch {
      return setError("This browser blocks the storage the hand-off needs. Copy the contract into the task form yourself.");
    }
    router.push("/app/post");
  }

  const warning = contextWarning(source.length);
  const cost = model ? estimateMaxCostUsd(source.length + question.length, DEFAULT_MAX_TOKENS, model.inputUsdPerMtok, model.outputUsdPerMtok) : null;

  return (
    <form onSubmit={send}>
      <section className="block">
        <div className="block__head"><h2>Ask</h2></div>
        <div className="precheck-model">
          <span className="precheck-tag"><Icon name="lock" size={16} />Locksley · {MODEL_LABEL}</span>
        </div>
        <div className="fields">
          <div className="field field--wide">
            <label htmlFor="precheck-source">Solidity source</label>
            <textarea id="precheck-source" className="code" value={source} onChange={(e) => setSource(e.target.value)} rows={12} spellCheck={false} placeholder={"pragma solidity 0.8.24;\n\ncontract Vault { ... }"} />
            {warning ? <p className="form-error" role="status">{warning}</p> : null}
            <p className="hint">To have a worker try to break it, use "Post as task": it opens the sealed task form with this contract, and the contract stays in this browser on the way.</p>
          </div>
          <div className="field field--wide">
            <label htmlFor="precheck-question">Question</label>
            <textarea id="precheck-question" value={question} onChange={(e) => setQuestion(e.target.value)} rows={3} />
          </div>
          <ChatAccess prefix="precheck" chat={free} freeAllowed />
          {!useFree ? (
          <div className="field field--wide">
            <label htmlFor="precheck-key">Your OffRouter key</label>
            <input id="precheck-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="off_sk_..." aria-invalid={apiKey !== "" && !keyLooksValid(apiKey)} />
            <p className="hint">
              Prepaid key from offrouter.org. It stays in this browser (this tab only, unless you tick the box) and is sent only to offrouter.org. We never receive it.
            </p>
            <label className="precheck-check" htmlFor="precheck-remember">
              <input id="precheck-remember" type="checkbox" checked={remember} onChange={(e) => { setRemember(e.target.checked); if (keyLooksValid(apiKey)) persistKey(apiKey, e.target.checked); }} />
              Remember the key on this device (local storage)
            </label>
          </div>
          ) : null}
        </div>

        <div className="precheck-actions" style={{ marginTop: "var(--space-4)" }}>
          <button className="button button--blue chamfer" type="submit" disabled={busy}>
            {busy ? "Working…" : "Verify the enclave and send"}
          </button>
          <button className="button button--outline chamfer" type="button" onClick={postAsTask} disabled={busy || !source.trim()}>Post as task</button>
          {busy ? <button className="button button--outline chamfer" type="button" onClick={() => abortRef.current?.abort()}>Stop</button> : null}
          {apiKey && !useFree ? <button className="button button--outline chamfer" type="button" onClick={forget} disabled={busy}>Forget the key</button> : null}
        </div>
        <p className="hint" style={{ marginTop: "var(--space-3)" }}>
          {model && cost !== null
            ? `Price per million tokens: ${formatPrice(model.inputUsdPerMtok)} in, ${formatPrice(model.outputUsdPerMtok)} out. This call: ${formatCost(cost)} at most. Pressing send loads the enclave verifier (1.4 MB).`
            : modelError ?? "Reading the price from OffRouter…"}
        </p>

        {verification.state === "checking" ? <div className="precheck-verify" role="status"><p>Checking the enclave's attestation in your browser…</p></div> : null}
        {verification.state === "ok" ? (
          <div className="precheck-verify precheck-verify--ok" role="status">
            <Icon name="check" size={16} />
            <p>
              <strong>Verified</strong> · key_id <code>{shortKeyId(verification.attested.keyId)}</code>. OffRouter's verifier code (pinned by hash) confirmed both Intel quotes, the same measurements in both, and that key_id is the sha256 of the key. Messages are encrypted to that key.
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
        <div className="block__head"><h2>Scan with Kestrel</h2></div>
        <p className="hint">Kestrel tries to actually break this contract on a fresh chain and shows the exploit if it works. It is a search by fixed patterns, not an AI opinion. Free for holders, otherwise 0.10 USDG by signing one payment.</p>
        <KestrelScan source={source} onPostAsTask={postAsTask} />
      </section>

      {answer || busy ? (
        <section className="block">
          <div className="block__head"><h2>Answer</h2></div>
          <div className="precheck-model">
            <span className="precheck-tag precheck-tag--opinion">AI opinion, not a checked exploit</span>
            <span className="precheck-tag">Locksley · {MODEL_LABEL}</span>
          </div>
          <pre className="sealed-view precheck-answer" aria-live="polite">{answer || "Waiting for the enclave…"}</pre>
          <p className="hint">Decrypted in your browser. Not Kestrel output: nothing here ran an exploit.</p>
        </section>
      ) : null}

      <section className="block">
        <div className="block__head"><h2>What this does and does not hide</h2></div>
        <ul className="precheck-facts">
          <li><strong>Hidden from the gateway and from us:</strong> your contract, your question and the answer. They are encrypted in this browser and decrypted here.</li>
          <li><strong>OffRouter's gateway still sees:</strong> the model, max_tokens and other settings, the length of each message, token counts, your IP address and who paid.</li>
          <li><strong>The check itself</strong> contacts Intel's attestation service and other hosted collateral services, so those see that a check happened.</li>
          <li><strong>Limits:</strong> context is 32,768 tokens (about {CONTEXT_WARN_CHARS.toLocaleString("en-US")} characters of Solidity). Encrypted calls cannot use tools, logprobs or live lookups.</li>
          <li><strong>An opinion, not a result.</strong> The model can be wrong or miss things. For a checked exploit, post a task.</li>
        </ul>
      </section>
    </form>
  );
}

"use client";
// The arbiter's attestation checked in this browser (lib/browser-verify.ts): a hook for the post form, a one-line
// status next to the arbiter, and a full panel for the Arbiter page. The check loads the Intel quote verifier only when
// it runs, fetches the list of published builds from GitHub and the collateral from Phala's PCCS, and runs the same
// steps as our Worker.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ArbiterAttestationDoc } from "@enclaus/core";
import { callApi } from "@/lib/client/api";
import { errorText } from "@/lib/client/wallet";
import { type BrowserVerdict, browserDeps, verifyInBrowser } from "@/lib/browser-verify";
import { Icon } from "./Icon";

export type BrowserCheck = { state: "idle" } | { state: "checking" } | BrowserVerdict;

/** Runs the check once for `doc` when `auto` is set (and the arbiter is a real enclave), or on demand with run(). */
export function useBrowserVerify(doc: ArbiterAttestationDoc | null, auto: boolean) {
  const [check, setCheck] = useState<BrowserCheck>({ state: "idle" });
  const inFlight = useRef<Promise<BrowserVerdict> | null>(null);

  const run = useCallback((): Promise<BrowserVerdict> => {
    if (!doc) return Promise.resolve({ state: "unavailable", why: "The arbiter's attestation is not loaded yet." });
    if (inFlight.current) return inFlight.current;
    setCheck({ state: "checking" });
    const promise = verifyInBrowser(doc, browserDeps()).catch(
      (caught): BrowserVerdict => ({ state: "unavailable", why: `The check could not run in this browser: ${errorText(caught)}`.slice(0, 300) }),
    );
    inFlight.current = promise;
    void promise.then((verdict) => {
      setCheck(verdict);
      inFlight.current = null;
    });
    return promise;
  }, [doc]);

  useEffect(() => {
    if (auto && doc?.mode === "TDX") void run();
  }, [auto, doc, run]);

  return { check, run };
}

/** One line for the post form's arbiter box. */
export function BrowserCheckLine({ check }: { check: BrowserCheck }) {
  if (check.state === "idle") return null;
  if (check.state === "checking") return <span className="hint" role="status">Checking the enclave in your browser…</span>;
  if (check.state === "verified") return <span className="hint" role="status">Verified in your browser too: Intel's signature, these keys, and a published build.</span>;
  if (check.state === "unavailable") return <span className="hint" role="status">Could not double-check in your browser ({check.why}) Our server verified it.</span>;
  return <span className="form-error" role="alert">Your browser could not verify the enclave: {check.why} Do not seal.</span>;
}

/** The Arbiter page: a button, then what was proved and what was not. */
export function BrowserVerifyPanel() {
  const [doc, setDoc] = useState<ArbiterAttestationDoc | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { check, run } = useBrowserVerify(doc, false);

  useEffect(() => {
    callApi<ArbiterAttestationDoc>("/api/arbiter").then(setDoc, (caught) => setLoadError(errorText(caught)));
  }, []);

  const busy = check.state === "checking";
  return (
    <section className="block">
      <div className="block__head"><h2>Verify in your browser</h2></div>
      <p className="hint">
        Our server checks the enclave before anything is sealed. This repeats the check here, so you do not have to take our word: this page fetches the attestation, the list of published builds from the public GitHub repo, and Intel's collateral through our enclave host's collateral service, then checks Intel's signature on the quote, that the sealing keys are bound in it, the event log, and that the build is on the published list. It loads a verifier of about 460 KB the first time.
      </p>
      <div className="precheck-actions">
        <button className="button button--blue chamfer" type="button" onClick={() => void run()} disabled={busy || !doc || doc.mode !== "TDX"}>
          {busy ? "Checking…" : check.state === "verified" ? "Check again" : "Verify in my browser"}
        </button>
      </div>
      {loadError ? <p className="form-error" role="alert">{loadError}</p> : null}
      {doc && doc.mode !== "TDX" ? <p className="hint">The arbiter is not running in an enclave right now, so there is nothing to verify.</p> : null}

      {check.state === "checking" ? <div className="precheck-verify" role="status"><p>Fetching the quote's collateral and checking it. This can take a few seconds.</p></div> : null}
      {check.state === "verified" ? (
        <div className="precheck-verify precheck-verify--ok" role="status">
          <Icon name="check" size={16} />
          <p>
            <strong>Verified in your browser</strong> at {new Date(check.checkedAt * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC. Intel TCB status {check.result.tcbStatus}. Build <code>{check.result.composeHash.slice(0, 12)}…</code> is one of {check.builds} current published {check.builds === 1 ? "build" : "builds"}. The sealing keys on this page are the ones bound in the quote.
          </p>
        </div>
      ) : null}
      {check.state === "unavailable" ? (
        <div className="precheck-verify" role="status"><p><strong>Could not finish.</strong> {check.why} This says nothing against the enclave; try again.</p></div>
      ) : null}
      {check.state === "failed" ? (
        <div className="precheck-verify precheck-verify--fail" role="alert">
          <Icon name="x" size={16} />
          <p><strong>Not verified.</strong> {check.why.charAt(0).toUpperCase() + check.why.slice(1)}{/[.!?]$/.test(check.why) ? "" : "."} Do not seal anything to this arbiter until it is explained.</p>
        </div>
      ) : null}

      <p className="hint" style={{ marginTop: "var(--space-3)" }}>
        What this still does not cover: you trust Intel TDX and the cloud host's key service; the keys belong to the enclave app, not to one build; and the collateral comes through our enclave host's collateral service. Intel signs it, so that service cannot forge it, but it could serve an older copy, so a very recent revocation might be missed.
      </p>
    </section>
  );
}

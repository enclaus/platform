"use client";
// Post a sealed task. Everything sealed is built and encrypted here, in the browser: the server
// receives only ciphertext (one box for the arbiter, one for the requester's own key), the public
// summary and the commitment. No money moves: the bounty is locked when you approve a worker.
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { type ArbiterAttestationDoc, type Condition, type TaskTerms, commitmentOfTerms, randomSalt, sealTo, validateTerms } from "@enclaus/core";
import { callApi } from "@/lib/client/api";
import { sealingPlan, unlockKey } from "@/lib/client/keys";
import { errorText } from "@/lib/client/wallet";
import { type PrefillFrom, takePrefill, withScenarioStarter } from "@/lib/task-prefill";
import { usdg } from "@/lib/task-view";
import { BrowserCheckLine, useBrowserVerify } from "./BrowserVerify";
import { Select } from "./Select";

type Template = Condition["template"];
interface Arbiter {
  mode: string;
  signer: string;
  sealingPublicKey: string;
  sealingPublicKeyV2?: string | null;
}

const MAX_BOUNTY = 50;
const newTaskId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Starting values from the link (e.g. the guided test run): only public, non-sealed choices. */
export interface PostPreset {
  summary?: string;
  template?: Template;
  getter?: string;
  scenarioEth?: string;
  bounty?: string;
  attempts?: number;
}

export function PostForm({ wallet, preset = {} }: { wallet: Address | null; preset?: PostPreset }) {
  const router = useRouter();
  const [arbiter, setArbiter] = useState<Arbiter | null>(null);
  const [arbiterError, setArbiterError] = useState<string | null>(null);

  const [summary, setSummary] = useState(preset.summary ?? "");
  const [source, setSource] = useState("");
  const [scenarioEth, setScenarioEth] = useState(preset.scenarioEth ?? "0");
  const [template, setTemplate] = useState<Template>(preset.template ?? "funds-leave");
  const [assetKind, setAssetKind] = useState<"eth" | "erc20">("eth");
  const [tokenAddress, setTokenAddress] = useState("");
  const [getter, setGetter] = useState(preset.getter ?? "owner()");
  const [lhs, setLhs] = useState("totalAssets()");
  const [op, setOp] = useState<">=" | "<=" | "==">(">=");
  const [rhs, setRhs] = useState("totalSupply()");
  const [bounty, setBounty] = useState(preset.bounty ?? "10");
  const [maxAttempts, setMaxAttempts] = useState(preset.attempts ?? 3);
  const [deadlineHours, setDeadlineHours] = useState(72);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set when the contract came from the pre-check or the chat (lib/task-prefill.ts): it never left this tab.
  const [handoff, setHandoff] = useState<PrefillFrom | null>(null);

  useEffect(() => {
    callApi<Arbiter>("/api/arbiter").then(setArbiter, (caught) => setArbiterError(errorText(caught)));
  }, []);

  // The same attestation, checked again here in the browser (lib/browser-verify.ts). The API's answer carries the whole
  // document; the keys this form seals to are the ones the check proves.
  const browser = useBrowserVerify(arbiter as unknown as ArbiterAttestationDoc | null, true);

  useEffect(() => {
    let prefill = null;
    try {
      prefill = takePrefill(window.sessionStorage);
    } catch {
      // storage blocked: nothing to hand over
    }
    if (!prefill) return;
    const incoming = withScenarioStarter(prefill.source);
    setSource((current) => current || incoming);
    setHandoff(prefill.from);
  }, []);

  const condition: Condition = useMemo(() => {
    if (template === "role-taken") return { template, getter: getter.trim() };
    if (template === "invariant") return { template, lhs: lhs.trim(), op, rhs: rhs.trim() };
    return { template, asset: assetKind === "eth" ? { kind: "eth" } : { kind: "erc20", address: tokenAddress.trim() as Address } };
  }, [template, getter, lhs, op, rhs, assetKind, tokenAddress]);

  const bountyNumber = Number(bounty);
  const bountyOk = /^\d+(\.\d{1,6})?$/.test(bounty) && bountyNumber > 0 && bountyNumber <= MAX_BOUNTY;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (!wallet) return setError("Sign in with your wallet first (bottom of the sidebar).");
    if (!arbiter) return setError("The arbiter's key is not loaded yet.");
    // A check that ran and failed is evidence against the enclave: seal nothing. One that could not run (GitHub or the
    // collateral host unreachable) is not, and our own server's check still stands.
    if (arbiter.mode === "TDX") {
      const verdict = await browser.run();
      if (verdict.state === "failed") return setError(`Your browser could not verify the enclave, so nothing was sealed: ${verdict.why}`);
    }
    if (!bountyOk) return setError(`The bounty must be more than 0 and at most ${MAX_BOUNTY} USDG, with up to 6 decimals.`);
    // A task nobody can solve would lock the bounty until the deadline: refuse the clear case.
    if (template === "funds-leave" && assetKind === "eth" && !(Number(scenarioEth) > 0)) {
      return setError('"Funds leave (ETH)" needs ETH in the scenario: with 0 ETH there is nothing to take, so no worker can ever solve it. Set "ETH sent to Scenario on deploy", or pick another condition.');
    }
    try {
      setBusy("Unlocking your sealing key in the wallet");
      const keys = await unlockKey(wallet);
      // Format v2 (hybrid post-quantum) when the arbiter has an X-Wing key, else v1.
      const plan = sealingPlan(arbiter, keys);
      const id = newTaskId();
      const terms: TaskTerms = {
        v: 1,
        taskId: id,
        target: { kind: "source", source, scenarioEth: scenarioEth.trim() || "0" },
        condition,
        bountyUsdg: bounty,
        maxAttempts,
        requesterKey: plan.ownKey,
        salt: randomSalt(),
      };
      validateTerms(terms, id); // the same check the arbiter runs, so mistakes show here
      setBusy("Sealing in this browser");
      const text = JSON.stringify(terms);
      const sealed = {
        arbiter: await sealTo(text, plan.arbiterKey, `task-terms:${id}`),
        requester: await sealTo(text, plan.ownKey, `task-terms:${id}`),
      };
      setBusy("Publishing");
      await callApi("/api/tasks", { id, commitment: commitmentOfTerms(terms), bountyUsdg: bounty, maxAttempts, deadlineHours, summary: summary.trim(), terms: sealed, requesterKey: plan.ownKey });
      router.push(`/app/tasks/${id}?just=posted`);
    } catch (caught) {
      setError(errorText(caught));
      setBusy(null);
    }
  }

  return (
    <div className="layout">
      <form id="post-form" onSubmit={submit}>
        <section className="block">
          <div className="block__head"><h2>Task type</h2><span>One type live</span></div>
          <div className="types">
            <label className="type"><input type="radio" name="type" defaultChecked /><b>Exploit check</b><span>A worker tries to make your condition true on a local chain. Pay only if it works.</span></label>
            <label className="type is-soon"><input type="radio" name="type" disabled /><b>Gas optimisation</b><span>Same tests pass, gas below your target.</span></label>
          </div>
        </section>

        <section className="block">
          <div className="block__head"><h2>Public summary</h2><span>The only part workers see first</span></div>
          <div className="fields">
            <div className="field field--wide">
              <label htmlFor="summary">One line about the task</label>
              <input id="summary" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Exploit check: one vault contract with deposits and withdrawals" maxLength={280} required minLength={3} />
            </div>
            <p className="hint field--wide">Do not name the project or paste code here. This line is public.</p>
          </div>
        </section>

        <section className="block">
          <div className="block__head"><h2>Target</h2><span>Must be yours</span></div>
          <div className="segmented" role="group" aria-label="Target kind">
            <button type="button" aria-pressed="false" disabled title="Coming later">Deployed contract (later)</button>
            <button type="button" aria-pressed="true">Unreleased source</button>
          </div>
          <div className="fields">
            <div className="field field--wide">
              <label htmlFor="source">Solidity source</label>
              {handoff ? (
                <p className="hint" role="status">
                  Filled in from the {handoff === "chat" ? "private chat" : "pre-check"}. The contract stayed in this browser. The Scenario at the bottom is a starting point: add the constructor arguments and any set-up before you seal.
                </p>
              ) : null}
              <textarea id="source" className="code" value={source} onChange={(e) => setSource(e.target.value)} rows={12} spellCheck={false} required
                placeholder={"// One file. It must contain contract Scenario with function target() returning the contract to attack.\npragma solidity 0.8.24;\n\ncontract Scenario { ... }"} />
            </div>
            <div className="field">
              <label htmlFor="scenario-eth">ETH sent to Scenario on deploy</label>
              <input id="scenario-eth" className="num" value={scenarioEth} onChange={(e) => setScenarioEth(e.target.value)} inputMode="decimal" />
            </div>
            <p className="hint field--wide">Compiled with Solidity 0.8.24 or 0.7.6. Deployed contracts on a fork come later.</p>
          </div>
        </section>

        <section className="block">
          <div className="block__head"><h2>Condition</h2><span>Fixed once you seal</span></div>
          <div className="fields">
            <div className="field field--wide">
              <label htmlFor="template">What counts as broken</label>
              <Select<Template>
                id="template"
                value={template}
                onChange={setTemplate}
                options={[
                  { value: "funds-leave", label: "Funds leave", description: "The attacker ends with more than it started with" },
                  { value: "role-taken", label: "Role taken", description: "A privileged role ends up with the attacker" },
                  { value: "invariant", label: "Invariant breaks", description: "A rule that held before stops holding" },
                ]}
              />
            </div>
            {template === "funds-leave" ? (
              <>
                <div className="field">
                  <label htmlFor="asset">Asset</label>
                  <Select<"eth" | "erc20">
                    id="asset"
                    value={assetKind}
                    onChange={setAssetKind}
                    options={[
                      { value: "eth", label: "ETH", description: "Native ETH held by the target" },
                      { value: "erc20", label: "An ERC-20 token", description: "A token at an address you give" },
                    ]}
                  />
                </div>
                {assetKind === "erc20" ? (
                  <div className="field">
                    <label htmlFor="token">Token address</label>
                    <input id="token" className="mono" value={tokenAddress} onChange={(e) => setTokenAddress(e.target.value)} placeholder="0x…" spellCheck={false} />
                  </div>
                ) : null}
                {assetKind === "erc20" ? (
                  <p className="hint field--wide" role="note">
                    <strong>Check this first.</strong> The arbiter only sees that the attacker ends with more of this token, not how.
                    If your Scenario lets anyone buy it, deposit for it or claim it for free, a worker can be paid without finding
                    a bug. In that case use ETH or an invariant.
                  </p>
                ) : null}
              </>
            ) : null}
            {template === "role-taken" ? (
              <div className="field field--wide">
                <label htmlFor="getter">View that returns the role holder</label>
                <input id="getter" className="mono" value={getter} onChange={(e) => setGetter(e.target.value)} spellCheck={false} />
              </div>
            ) : null}
            {template === "invariant" ? (
              <>
                <div className="field">
                  <label htmlFor="lhs">Left view (uint256)</label>
                  <input id="lhs" className="mono" value={lhs} onChange={(e) => setLhs(e.target.value)} spellCheck={false} />
                </div>
                <div className="field">
                  <label htmlFor="op">Must stay</label>
                  <Select<">=" | "<=" | "==">
                    id="op"
                    value={op}
                    onChange={setOp}
                    options={[
                      { value: ">=", label: "Greater or equal" },
                      { value: "<=", label: "Less or equal" },
                      { value: "==", label: "Equal" },
                    ]}
                  />
                </div>
                <div className="field">
                  <label htmlFor="rhs">Right view (uint256)</label>
                  <input id="rhs" className="mono" value={rhs} onChange={(e) => setRhs(e.target.value)} spellCheck={false} />
                </div>
              </>
            ) : null}
            <div className="field field--wide">
              <div className="predicate">
                <div className="predicate__bar"><span>CONDITION PREVIEW</span><span>Checked by the arbiter</span></div>
                <pre>{conditionPreview(condition)}</pre>
              </div>
            </div>
            <p className="hint field--wide">The condition is sealed with your contract. A worker sees it only after you approve them.</p>
          </div>
        </section>

        <section className="block">
          <div className="block__head"><h2>Bounty</h2><span>Paid only on a true condition</span></div>
          <div className="fields fields--3">
            <div className="field">
              <label htmlFor="bounty">Bounty (USDG)</label>
              <input id="bounty" className="num" value={bounty} onChange={(e) => setBounty(e.target.value)} inputMode="decimal" aria-invalid={!bountyOk} />
            </div>
            <div className="field">
              <label htmlFor="attempts">Attempts for the worker</label>
              <Select<number>
                id="attempts"
                value={maxAttempts}
                onChange={setMaxAttempts}
                options={[1, 2, 3, 5, 10].map((n) => ({ value: n, label: String(n), description: n === 1 ? "One try" : `${n} tries` }))}
              />
            </div>
            <div className="field">
              <label htmlFor="deadline">Deadline after locking</label>
              <Select<number>
                id="deadline"
                value={deadlineHours}
                onChange={setDeadlineHours}
                options={[
                  { value: 72, label: "72 hours", description: "Refund possible after 3 days" },
                  { value: 168, label: "7 days", description: "Refund possible after a week" },
                ]}
              />
            </div>
            <p className="hint field--wide">Pilot limit: up to {MAX_BOUNTY} USDG per task. The escrow contract (Bull) is not audited yet.</p>
          </div>
        </section>
      </form>

      <aside className="summary" aria-label="Summary">
        <div className="block">
          <div className="summary__section is-sealed">
            <h3>Stays sealed</h3>
            <ul><li>Your contract source</li><li>Your condition</li><li>The exploit, if one is found</li></ul>
          </div>
          <div className="summary__section is-public">
            <h3>Public</h3>
            <ul><li>The one-line summary and the bounty</li><li>Your wallet, and later the worker&apos;s</li><li>A hash that commits to the sealed terms</li></ul>
          </div>
          <div className="summary__section">
            <div className="money">
              <div>Bounty <b>{bountyOk ? usdg(bounty) : "check the amount"}</b></div>
              <div>Locked now <b>0.00 USDG</b></div>
              <div className="total">Locked when you approve a worker <b>{bountyOk ? usdg(bounty) : "-"}</b></div>
            </div>
          </div>
          <div className="summary__section arbiter">
            {arbiter ? (
              <>
                <span className={arbiter.mode === "TDX" ? "status status--pass" : "status status--wait"}>{arbiter.mode === "TDX" ? "Intel TDX" : arbiter.mode}</span>
                <span>{arbiter.mode === "SIMULATED" ? "Not running in an enclave yet. Use test contracts only." : "Enclave attestation checked before sealing."}</span>
                <code>arbiter {arbiter.signer.slice(0, 6)}…{arbiter.signer.slice(-4)}</code>
                <BrowserCheckLine check={browser.check} />
              </>
            ) : (
              <span className={arbiterError ? "status status--fail" : "status status--info"}>{arbiterError ?? "Loading the arbiter's key"}</span>
            )}
          </div>
          <div className="summary__section">
            <button className="button button--blue chamfer submit" type="submit" form="post-form" disabled={busy !== null || !arbiter}>
              {busy ?? "Seal and publish"}
            </button>
            {error ? <p className="form-error" role="alert">{error}</p> : null}
            <p className="fine">Your browser encrypts everything before upload. The server stores only ciphertext.</p>
          </div>
        </div>
      </aside>
    </div>
  );
}

function conditionPreview(condition: Condition): string {
  if (condition.template === "role-taken") return `broken if\n  target.${condition.getter || "…"} == attacker\n  and it was not the attacker before\nrun      twice, fresh local chain each time`;
  if (condition.template === "invariant") return `broken if\n  target.${condition.lhs || "…"} ${condition.op} target.${condition.rhs || "…"}\n  held before, and no longer holds after\nrun      twice, fresh local chain each time`;
  const asset = condition.asset.kind === "eth" ? "ETH" : condition.asset.address || "token";
  return `broken if\n  attacker.balance(${asset}) > start.balance(${asset})\nrun      twice, fresh local chain each time`;
}

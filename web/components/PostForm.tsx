"use client";
// Post a sealed task. Everything sealed is built and encrypted here, in the browser: the server
// receives only ciphertext (one box for the arbiter, one for the requester's own key), the public
// summary and the commitment. No money moves: the bounty is locked when you approve a worker.
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { type Address, type Hex, isAddress } from "viem";
import { type ArbiterAttestationDoc, type Condition, type Measure, type TaskTerms, commitmentOfTerms, randomSalt, sealTo, v4PositionLiquiditySlot, validateTerms } from "@enclaus/core";
import { callApi } from "@/lib/client/api";
import { SealingSecretNeeded, sealingPlan } from "@/lib/client/keys";
import { errorText, readOnRobinhood } from "@/lib/client/wallet";
import { type ImportedDraft, parseTaskDraft } from "@/lib/task-draft-import";
import { type PrefillFrom, takePrefill, withScenarioStarter } from "@/lib/task-prefill";
import { RETESTS_INCLUDED, RETEST_DAYS, arbiterDelivers } from "@/lib/retest-rules";
import { usdg } from "@/lib/task-view";
import { BrowserCheckLine, useBrowserVerify } from "./BrowserVerify";
import { SealingSecretPanel } from "./SealingSecretPanel";
import { Select } from "./Select";

type Template = Condition["template"];
type TargetKind = "source" | "fork";
type MeasureKind = "eth" | "erc20" | "v4" | "view";
const EXPLORER = "https://robinhoodchain.blockscout.com";
/** Blocks back from the newest when pinning a fork, so a fresh block that could still be replaced is not used. */
const PIN_MARGIN = 5n;
interface Arbiter {
  mode: string;
  signer: string;
  sealingPublicKey: string;
  sealingPublicKeyV2?: string | null;
  version?: string;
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
  const [targetKind, setTargetKind] = useState<TargetKind>("source");
  const [forkAddress, setForkAddress] = useState("");
  const [source, setSource] = useState("");
  const [scenarioEth, setScenarioEth] = useState(preset.scenarioEth ?? "0");
  const [template, setTemplate] = useState<Template>(preset.template ?? "funds-leave");
  const [assetKind, setAssetKind] = useState<"eth" | "erc20">("eth");
  const [tokenAddress, setTokenAddress] = useState("");
  const [getter, setGetter] = useState(preset.getter ?? "owner()");
  const [lhs, setLhs] = useState("totalAssets()");
  const [op, setOp] = useState<">=" | "<=" | "==">(">=");
  const [rhs, setRhs] = useState("totalSupply()");
  // target-loses
  const [measureKind, setMeasureKind] = useState<MeasureKind>("eth");
  const [measureToken, setMeasureToken] = useState("");
  const [poolManager, setPoolManager] = useState("");
  const [poolId, setPoolId] = useState("");
  const [tickLower, setTickLower] = useState("");
  const [tickUpper, setTickUpper] = useState("");
  const [positionSalt, setPositionSalt] = useState("");
  const [viewAddress, setViewAddress] = useState("");
  const [viewSignature, setViewSignature] = useState("");
  const [viewArgs, setViewArgs] = useState("");
  const [minDrop, setMinDrop] = useState("1");
  const [bounty, setBounty] = useState(preset.bounty ?? "10");
  const [maxAttempts, setMaxAttempts] = useState(preset.attempts ?? 3);
  const [deadlineHours, setDeadlineHours] = useState(72);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set when sealing needs the wallet's sealing secret first (lib/client/keys.ts, components/SealingSecretPanel.tsx).
  const [secretNeed, setSecretNeed] = useState<SealingSecretNeeded["need"] | null>(null);
  // Set when the contract came from the pre-check or the chat (lib/task-prefill.ts): it never left this tab.
  const [handoff, setHandoff] = useState<PrefillFrom | null>(null);
  // Import a draft (lib/task-draft-import.ts): pasted or read from a local file, parsed here, never sent.
  const [importOpen, setImportOpen] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [importNote, setImportNote] = useState<{ ok: boolean; text: string } | null>(null);

  function applyDraft(draft: ImportedDraft) {
    setTargetKind("fork");
    setForkAddress(draft.address);
    if (draft.template) setTemplate(draft.template);
    if (draft.getter) setGetter(draft.getter);
    if (draft.lhs) setLhs(draft.lhs);
    if (draft.op) setOp(draft.op);
    if (draft.rhs) setRhs(draft.rhs);
    if (draft.measure) {
      setMeasureKind(draft.measure.kind);
      if (draft.measure.kind === "erc20") setMeasureToken(draft.measure.token);
      if (draft.measure.kind === "view") {
        setViewAddress(draft.measure.address);
        setViewSignature(draft.measure.signature);
        setViewArgs(draft.measure.args.join(", "));
      }
    }
    if (draft.minDrop) setMinDrop(draft.minDrop);
    if (draft.bounty) setBounty(draft.bounty);
    if (draft.maxAttempts) setMaxAttempts(draft.maxAttempts);
    if (draft.deadlineHours) setDeadlineHours(draft.deadlineHours);
    if (draft.summary) setSummary(draft.summary);
  }

  function importDraft(raw: string) {
    const result = parseTaskDraft(raw);
    if (!result.ok) return setImportNote({ ok: false, text: result.error });
    applyDraft(result.draft);
    setDraftText("");
    setImportOpen(false);
    const left = result.skipped.length ? ` Not filled, check by hand: ${result.skipped.join(", ")}.` : "";
    setImportNote({ ok: true, text: `Draft imported into the form below. It stayed in this browser.${left} Review everything before you seal.` });
  }

  async function importFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 20_000) return setImportNote({ ok: false, text: "That file is too big to be a task draft." });
    importDraft(await file.text());
  }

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

  // On a deployed contract, "funds leave" could pay for trading gains elsewhere (validateTerms refuses it): switch away.
  useEffect(() => {
    if (targetKind === "fork" && template === "funds-leave") setTemplate("target-loses");
  }, [targetKind, template]);

  const measure: Measure | string = useMemo(() => measureFrom({ measureKind, measureToken, poolManager, poolId, tickLower, tickUpper, positionSalt, forkAddress, targetKind, viewAddress, viewSignature, viewArgs }),
    [measureKind, measureToken, poolManager, poolId, tickLower, tickUpper, positionSalt, forkAddress, targetKind, viewAddress, viewSignature, viewArgs]);

  const condition: Condition = useMemo(() => {
    if (template === "role-taken") return { template, getter: getter.trim() };
    if (template === "invariant") return { template, lhs: lhs.trim(), op, rhs: rhs.trim() };
    if (template === "target-loses") {
      const drop = minDrop.trim();
      return { template, measure: typeof measure === "string" ? { kind: "eth" } : measure, ...(drop && drop !== "1" ? { minDrop: drop } : {}) };
    }
    // The form does not offer "flag-flips" (the live arbiter does not know it yet), so the rest is "funds leave".
    return { template: "funds-leave", asset: assetKind === "eth" ? { kind: "eth" } : { kind: "erc20", address: tokenAddress.trim() as Address } };
  }, [template, getter, lhs, op, rhs, assetKind, tokenAddress, measure, minDrop]);

  // Every new task hands over its exploit after payment, as soon as the running arbiter can do it (0.7.0).
  const deliverExploit = arbiterDelivers(arbiter?.version);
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
    if (template === "target-loses" && typeof measure === "string") return setError(measure);
    if (targetKind === "fork" && !isAddress(forkAddress.trim())) return setError("Enter the deployed contract's address (0x and 40 hex characters).");
    if (targetKind === "source" && template === "funds-leave" && assetKind === "eth" && !(Number(scenarioEth) > 0)) {
      return setError('"Funds leave (ETH)" needs ETH in the scenario: with 0 ETH there is nothing to take, so no worker can ever solve it. Set "ETH sent to Scenario on deploy", or pick another condition.');
    }
    try {
      // A deployed contract is pinned to a block now, read through the wallet's own RPC (the address is sealed:
      // it never goes to our server). The arbiter forks Robinhood Chain at exactly this block.
      let target: TaskTerms["target"];
      if (targetKind === "fork") {
        setBusy("Reading Robinhood Chain in your wallet");
        const chain = await readOnRobinhood();
        const address = forkAddress.trim() as Address;
        const code = await chain.getCode({ address });
        if (!code || code === "0x") throw new Error(`There is no contract at ${address} on Robinhood Chain.`);
        const block = (await chain.getBlockNumber()) - PIN_MARGIN;
        target = { kind: "fork", address, blockNumber: block.toString() };
      } else {
        target = { kind: "source", source, scenarioEth: scenarioEth.trim() || "0" };
      }
      setBusy("Unlocking your sealing key in the wallet");
      // Format v2 (X-Wing) to the arbiter; our own copy to the v3 key (signature + this browser's sealing secret).
      const plan = await sealingPlan(arbiter, wallet);
      const id = newTaskId();
      const terms: TaskTerms = {
        v: 1,
        taskId: id,
        target,
        condition,
        bountyUsdg: bounty,
        maxAttempts,
        requesterKey: plan.ownKey,
        salt: randomSalt(),
        ...(deliverExploit ? { deliverExploit: true as const } : {}),
      };
      validateTerms(terms, id); // the same check the arbiter runs, so mistakes show here
      setBusy("Sealing in this browser");
      const text = JSON.stringify(terms);
      const sealed = {
        arbiter: await sealTo(text, plan.arbiterKey, `task-terms:${id}`),
        requester: await sealTo(text, plan.ownKey, `task-terms:${id}`),
      };
      setBusy("Publishing");
      await callApi("/api/tasks", { id, commitment: commitmentOfTerms(terms), bountyUsdg: bounty, maxAttempts, deadlineHours, summary: summary.trim(), terms: sealed, requesterKey: plan.ownKey, deliverExploit });
      router.push(`/app/tasks/${id}?just=posted`);
    } catch (caught) {
      if (caught instanceof SealingSecretNeeded) setSecretNeed(caught.need);
      setError(errorText(caught));
      setBusy(null);
    }
  }

  return (
    <div className="layout">
      <form id="post-form" onSubmit={submit}>
        <section className="block">
          <div className="block__head"><h2>Import a draft</h2><span>Optional</span></div>
          <div className="fields">
            <p className="hint field--wide">
              Have a task draft from an agent (for example the Enclaus pack for Aeon)? Paste its JSON block or pick the saved file, and the form below is filled in.
              The draft is read only in this browser: it is never put in a link or sent until you seal and post.
            </p>
            {importOpen ? (
              <>
                <div className="field field--wide">
                  <label htmlFor="draft-text">Task draft (JSON)</label>
                  <textarea id="draft-text" className="code" value={draftText} onChange={(e) => setDraftText(e.target.value)} rows={8} spellCheck={false}
                    placeholder={'{\n  "deployedContract": { "address": "0x…" },\n  "condition": { "template": "role-taken", "getter": "owner()" },\n  …\n}'} />
                </div>
                <div className="field">
                  <label htmlFor="draft-file">Or a saved file</label>
                  <input id="draft-file" type="file" accept=".json,.md,.txt,application/json,text/plain,text/markdown" onChange={(e) => void importFile(e.target.files?.[0])} />
                </div>
                <div className="field field--wide">
                  <button className="button button--blue chamfer" type="button" onClick={() => importDraft(draftText)} disabled={!draftText.trim()}>Fill the form</button>
                </div>
              </>
            ) : (
              <div className="field field--wide">
                <button className="button button--outline chamfer" type="button" onClick={() => { setImportOpen(true); setImportNote(null); }}>Import a draft</button>
              </div>
            )}
            {importNote ? <p className="hint field--wide" role="status">{importNote.text}</p> : null}
          </div>
        </section>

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
            <button type="button" aria-pressed={targetKind === "fork"} onClick={() => setTargetKind("fork")}>Deployed contract</button>
            <button type="button" aria-pressed={targetKind === "source"} onClick={() => setTargetKind("source")}>Unreleased source</button>
          </div>
          {targetKind === "fork" ? (
            <div className="fields">
              <div className="field field--wide">
                <label htmlFor="fork-address">Contract address on Robinhood Chain</label>
                <input id="fork-address" className="mono" value={forkAddress} onChange={(e) => setForkAddress(e.target.value)} placeholder="0x…" spellCheck={false} required />
              </div>
              {isAddress(forkAddress.trim()) ? (
                <p className="hint field--wide">
                  Workers read its verified source on <a className="tx-link" href={`${EXPLORER}/address/${forkAddress.trim()}?tab=contract`} target="_blank" rel="noreferrer">Blockscout</a>.
                </p>
              ) : null}
              <p className="hint field--wide">
                When you seal, your wallet reads the newest block and the task is pinned {PIN_MARGIN.toString()} blocks before it. The arbiter runs every
                exploit on a copy of Robinhood Chain at that block, twice, and the real chain is never touched. The address is sealed like the rest.
                Limit: the arbiter reads that copy through an RPC provider, which can see which contract and which storage the exploit reads.
              </p>
            </div>
          ) : (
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
            <p className="hint field--wide">Compiled with Solidity 0.8.24 or 0.7.6. For a contract that is already live, use Deployed contract.</p>
          </div>
          )}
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
                  ...(targetKind === "source" ? [{ value: "funds-leave" as Template, label: "Funds leave", description: "The attacker ends with more than it started with" }] : []),
                  { value: "target-loses", label: "Target loses", description: "Something the target holds goes down" },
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
                    <strong>Check this first.</strong> The arbiter counts more of this token only if the attacker spent no ETH on
                    balance, so buying it or depositing ETH for it does not count. If your Scenario lets anyone claim it for free
                    (a faucet or an open mint you meant to have), a worker can be paid without finding a bug. In that case use ETH
                    or an invariant.
                  </p>
                ) : null}
              </>
            ) : null}
            {template === "target-loses" ? (
              <>
                <div className="field">
                  <label htmlFor="measure">What it holds</label>
                  <Select<MeasureKind>
                    id="measure"
                    value={measureKind}
                    onChange={setMeasureKind}
                    options={[
                      { value: "eth", label: "ETH", description: "The target's ETH balance" },
                      { value: "erc20", label: "An ERC-20 token", description: "The target's balance of a token" },
                      { value: "v4", label: "Uniswap v4 position", description: "Liquidity the target owns in a v4 pool" },
                      { value: "view", label: "Any view", description: "A number a contract returns (advanced)" },
                    ]}
                  />
                </div>
                <div className="field">
                  <label htmlFor="min-drop">Smallest drop that counts (base units)</label>
                  <input id="min-drop" className="num" value={minDrop} onChange={(e) => setMinDrop(e.target.value)} inputMode="numeric" />
                </div>
                {measureKind === "erc20" ? (
                  <div className="field field--wide">
                    <label htmlFor="measure-token">Token address</label>
                    <input id="measure-token" className="mono" value={measureToken} onChange={(e) => setMeasureToken(e.target.value)} placeholder="0x…" spellCheck={false} />
                  </div>
                ) : null}
                {measureKind === "v4" ? (
                  <>
                    <div className="field field--wide">
                      <label htmlFor="pool-manager">PoolManager address</label>
                      <input id="pool-manager" className="mono" value={poolManager} onChange={(e) => setPoolManager(e.target.value)} placeholder="0x…" spellCheck={false} />
                    </div>
                    <div className="field field--wide">
                      <label htmlFor="pool-id">Pool id (bytes32)</label>
                      <input id="pool-id" className="mono" value={poolId} onChange={(e) => setPoolId(e.target.value)} placeholder="0x… (64 hex)" spellCheck={false} />
                    </div>
                    <div className="field">
                      <label htmlFor="tick-lower">Lower tick</label>
                      <input id="tick-lower" className="num" value={tickLower} onChange={(e) => setTickLower(e.target.value)} inputMode="numeric" />
                    </div>
                    <div className="field">
                      <label htmlFor="tick-upper">Upper tick</label>
                      <input id="tick-upper" className="num" value={tickUpper} onChange={(e) => setTickUpper(e.target.value)} inputMode="numeric" />
                    </div>
                    <div className="field field--wide">
                      <label htmlFor="position-salt">Position salt (optional)</label>
                      <input id="position-salt" className="mono" value={positionSalt} onChange={(e) => setPositionSalt(e.target.value)} placeholder="0x0… (empty = zero)" spellCheck={false} />
                    </div>
                    <p className="hint field--wide">The position owned by the target{targetKind === "fork" ? "" : " (your Scenario's target())"}: liquidity read from the PoolManager&apos;s storage, the same slot v4&apos;s StateLibrary reads. Swaps do not change it; only removing liquidity does.</p>
                  </>
                ) : null}
                {measureKind === "view" ? (
                  <>
                    <div className="field">
                      <label htmlFor="view-address">Contract to call</label>
                      <input id="view-address" className="mono" value={viewAddress} onChange={(e) => setViewAddress(e.target.value)} placeholder="0x…" spellCheck={false} />
                    </div>
                    <div className="field">
                      <label htmlFor="view-signature">View (returns a number)</label>
                      <input id="view-signature" className="mono" value={viewSignature} onChange={(e) => setViewSignature(e.target.value)} placeholder="balanceOf(address)" spellCheck={false} />
                    </div>
                    <div className="field field--wide">
                      <label htmlFor="view-args">Arguments, comma separated</label>
                      <input id="view-args" className="mono" value={viewArgs} onChange={(e) => setViewArgs(e.target.value)} placeholder="0x…, 42" spellCheck={false} />
                    </div>
                  </>
                ) : null}
                {typeof measure === "string" && measureKind !== "eth" ? <p className="hint field--wide" role="status">{measure}</p> : null}
                <p className="hint field--wide" role="note">
                  <strong>Check this first.</strong> The arbiter only sees that the value went down, not why. If anyone may lower it
                  without a bug (a public sweep or collect, a withdraw anyone can call, fees paid out), a worker can be paid for that.
                  Pick a value only a bug can lower.
                </p>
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
                <pre>{conditionPreview(condition, targetKind)}</pre>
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
            <ul><li>{targetKind === "fork" ? "Which contract, and the block" : "Your contract source"}</li><li>Your condition</li><li>The exploit, if one is found</li></ul>
          </div>
          <div className="summary__section is-public">
            <h3>Public</h3>
            <ul><li>The one-line summary and the bounty</li><li>Your wallet, and later the worker&apos;s</li><li>A hash that commits to the sealed terms</li></ul>
          </div>
          {deliverExploit ? (
            <div className="summary__section">
              <h3>If an exploit works</h3>
              <ul>
                <li>The worker is paid, then you get the exploit, sealed to you</li>
                {targetKind === "source" ? <li>You can run it against {RETESTS_INCLUDED} fixed versions within {RETEST_DAYS} days, at no extra cost</li> : null}
                <li>Workers see this rule before they ask for the task</li>
              </ul>
            </div>
          ) : null}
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
            {secretNeed && wallet ? <SealingSecretPanel wallet={wallet} need={secretNeed} onReady={() => { setSecretNeed(null); setError(null); }} /> : null}
            <p className="fine">Your browser encrypts everything before upload. The server stores only ciphertext.</p>
          </div>
        </div>
      </aside>
    </div>
  );
}

interface MeasureInput {
  measureKind: MeasureKind;
  measureToken: string;
  poolManager: string;
  poolId: string;
  tickLower: string;
  tickUpper: string;
  positionSalt: string;
  forkAddress: string;
  targetKind: TargetKind;
  viewAddress: string;
  viewSignature: string;
  viewArgs: string;
}

/** The target-loses measure from the form, or a plain reason why it is not complete yet. */
function measureFrom(input: MeasureInput): Measure | string {
  if (input.measureKind === "eth") return { kind: "eth" };
  if (input.measureKind === "erc20") return isAddress(input.measureToken.trim()) ? { kind: "erc20", token: input.measureToken.trim() as Address } : "Enter the token address.";
  if (input.measureKind === "view") {
    if (!isAddress(input.viewAddress.trim())) return "Enter the address of the contract to call.";
    if (!input.viewSignature.trim()) return "Enter the view, for example balanceOf(address).";
    const args = input.viewArgs.split(",").map((a) => a.trim()).filter(Boolean);
    return { kind: "view", address: input.viewAddress.trim() as Address, signature: input.viewSignature.replace(/\s+/g, ""), args };
  }
  // Uniswap v4 position owned by the target. On a fork the target is known; from source it is the Scenario's
  // target(), which is only known on the arbiter's chain, so the owner must be the deployed address.
  if (input.targetKind !== "fork") return "A Uniswap v4 position works with a deployed contract only.";
  if (!isAddress(input.forkAddress.trim())) return "Enter the contract address above first.";
  if (!isAddress(input.poolManager.trim())) return "Enter the PoolManager address.";
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.poolId.trim())) return "Enter the pool id (0x and 64 hex characters).";
  const tick = (text: string) => (/^-?\d{1,7}$/.test(text.trim()) && Math.abs(Number(text)) <= 887272 ? Number(text) : null);
  const lower = tick(input.tickLower);
  const upper = tick(input.tickUpper);
  if (lower === null || upper === null || lower >= upper) return "Enter the position's lower and upper tick (lower below upper).";
  const salt = input.positionSalt.trim() || `0x${"00".repeat(32)}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) return "The position salt must be 0x and 64 hex characters, or empty.";
  const slot = v4PositionLiquiditySlot(input.poolId.trim() as Hex, input.forkAddress.trim() as Address, lower, upper, salt as Hex);
  return { kind: "view", address: input.poolManager.trim() as Address, signature: "extsload(bytes32)", args: [slot] };
}

function conditionPreview(condition: Condition, targetKind: TargetKind): string {
  const where = targetKind === "fork" ? "run      twice, copy of Robinhood Chain at the pinned block" : "run      twice, fresh local chain each time";
  if (condition.template === "role-taken") return `broken if\n  target.${condition.getter || "…"} == attacker\n  and it was not the attacker before\n${where}`;
  if (condition.template === "invariant") return `broken if\n  target.${condition.lhs || "…"} ${condition.op} target.${condition.rhs || "…"}\n  held before, and no longer holds after\n${where}`;
  if (condition.template === "target-loses") {
    const m = condition.measure;
    const value = m.kind === "eth" ? "target.balance(ETH)" : m.kind === "erc20" ? `target.balance(${m.token})` : m.signature === "extsload(bytes32)" ? `v4 position liquidity (slot ${String(m.args?.[0] ?? "").slice(0, 10)}…)` : `${m.address.slice(0, 8)}….${m.signature}`;
    return `broken if\n  ${value} drops by ${condition.minDrop ?? "1"} or more\n${where}`;
  }
  if (condition.template === "flag-flips") return `broken if\n  target.${condition.getter || "…"} ends as ${condition.to}\n  and started as ${!condition.to}\n${where}`;
  const asset = condition.asset.kind === "eth" ? "ETH" : condition.asset.address || "token";
  return `broken if\n  attacker.balance(${asset}) > start.balance(${asset})\n${where}`;
}

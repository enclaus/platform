// /proof/<id>: public proof of one paid task, from the sealed terms to the payout (lib/proof.ts).
// Rendered on the server so checkers without a wallet or JavaScript can read it. No sign in.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import "../../../styles/proof.css";
import { Icon } from "@/components/Icon";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { VerifyVerdict, VerifyVerdictPq } from "@/components/VerifyVerdict";
import { database } from "@/lib/env";
import { type TaskProof, taskProof } from "@/lib/proof";
import { EXPLORER, usdg } from "@/lib/task-view";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  return {
    title: `Task proof ${id.slice(0, 8)}`,
    description: "Every public step of one paid Enclaus task, from the sealed terms to the payout, with nothing sealed shown.",
    alternates: { types: { "application/json": `/api/tasks/${id}/proof` } },
  };
}

const minute = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const short = (value: string) => `${value.slice(0, 10)}…${value.slice(-8)}`;
const shortWallet = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

function duration(seconds: number): string {
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** Icons from the diagram set in the sprite (d-*), which the Icon component does not list. */
function StepIcon({ name }: { name: string }) {
  return (
    <svg className="icon" aria-hidden="true">
      <use href={`/assets/icons.svg#${name}`} />
    </svg>
  );
}

function Tx({ hash }: { hash: string }) {
  return <a href={`${EXPLORER}/tx/${hash}`} target="_blank" rel="noreferrer">{short(hash)}</a>;
}

function Wallet({ address }: { address: string }) {
  return <a href={`${EXPLORER}/address/${address}`} target="_blank" rel="noreferrer">{shortWallet(address)}</a>;
}

function Sealed({ children }: { children: ReactNode }) {
  return <span className="proof-sealed"><Icon name="eye-slash" />{children}</span>;
}

function Step(props: { icon: string; title: string; time?: string; text: string; rows: [string, ReactNode][] }) {
  return (
    <li className="proof-step">
      <div className="proof-step__mark"><StepIcon name={props.icon} /></div>
      <div className="proof-step__body">
        <div className="proof-step__top">
          <h3>{props.title}</h3>
          {props.time ? <span className="proof-step__time">{props.time}</span> : null}
        </div>
        <p className="proof-step__text">{props.text}</p>
        <dl className="proof-rows">
          {props.rows.map(([label, value]) => (
            <div className="proof-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      </div>
    </li>
  );
}

/** The ML-DSA-65 verdict signature (arbiter 0.6.0+): evidence that stays checkable if secp256k1 falls. */
function PqRow({ pq }: { pq: TaskProof["pq"] }) {
  if (!pq) return <span>None: checked before the arbiter signed verdicts with ML-DSA too</span>;
  if (pq.valid === null) return <span>ML-DSA-65 signature present; the enclave&apos;s ML-DSA key is not verified yet</span>;
  return <span>ML-DSA-65 · {pq.valid ? <span className="proof-good">valid for the attested key</span> : <span className="proof-bad">does not match the attested key</span>}</span>;
}

export default async function ProofPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const proof = await taskProof(database(), id);
  if (!proof) notFound();
  const { verdict, signer } = proof;
  const fullJson = JSON.stringify({ ...verdict, signature: proof.signature, ...(proof.pq ? { pqSignature: proof.pq.signature } : {}) }, null, 2);

  return (
    <div className="proof-page">
      <SiteHeader />
      <main className="proof">
        <div className="proof__crumbs"><a href="/stats">Stats</a> / Task {proof.taskId}</div>
        <div className="proof__head">
          <h1 className="display">{signer.enclave ? "Paid After An Enclave Check" : "Paid After An Arbiter Check"}</h1>
          <p>Every public step of one task, from the sealed terms to the payout, with the evidence for each. The contract, the condition and the exploit stay sealed: this page shows only their hashes.</p>
        </div>

        <div className="proof__facts">
          <div className="proof__fact"><span>State</span><b><Icon name="check" size={16} />Paid</b></div>
          <div className="proof__fact"><span>Bounty</span><b>{usdg(proof.bountyUsdg)}</b></div>
          <div className="proof__fact"><span>Arbiter</span><b>{verdict.mode === "TDX" ? "Intel TDX" : "Outside an enclave"}</b></div>
          <div className="proof__fact"><span>Post to payout</span><b>{duration(proof.paidAt - proof.postedAt)}</b></div>
        </div>

        <p className="proof__note"><strong>Public summary</strong> &ldquo;{proof.summary}&rdquo;. Posted by an Enclaus wallet listed on <a href="/docs/verify">Verify</a>.</p>

        <h2>What happened</h2>
        <ol className="proof-steps">
          <Step
            icon="d-lock"
            title="1. Sealed in the requester's browser"
            time={minute(proof.postedAt)}
            text="The browser encrypted the terms to the arbiter's key and kept a salted hash of them. Our server stored only the ciphertext."
            rows={[
              ["Terms commitment", proof.commitment],
              ["Sealed terms box", verdict.termsHash],
              ["Contract and condition", <Sealed key="s">Sealed, not shown</Sealed>],
            ]}
          />
          <Step
            icon="d-vault"
            title="2. Bounty locked in escrow"
            text={`${usdg(proof.bountyUsdg)} went into a Bull escrow agreement on Robinhood Chain. Its only release path is an attest by the arbiter's signer.`}
            rows={[
              ["Lock transaction", <Tx key="t" hash={proof.escrow.lockTx} />],
              ["Escrow", <span key="e">Agreement #{proof.escrow.agreementId} on <Wallet address={proof.escrow.contract} /></span>],
              ["Requester", <Wallet key="w" address={proof.requester} />],
            ]}
          />
          <Step
            icon="d-robot"
            title="3. Worker approved, terms sealed to it"
            text="Only the approved worker could open the terms. Other wallets saw the public summary only."
            rows={[["Worker", <Wallet key="w" address={proof.worker} />]]}
          />
          <Step
            icon="d-cpu"
            title={signer.enclave ? "4. Exploit checked inside the enclave" : "4. Exploit checked by the arbiter"}
            time={minute(proof.checkedAt)}
            text="The arbiter opened the terms, recomputed the commitment from them, ran the exploit twice on a fork and signed the verdict."
            rows={[
              ["Outcome", <span key="o"><span className="proof-pill"><Icon name="check" />{verdict.outcome}</span> · attempt {proof.attempt} of {proof.maxAttempts}</span>],
              ["Sealed exploit box", verdict.exploitHash],
              ["Commitment in verdict", <span key="c">{short(verdict.commitment)} · {proof.commitmentMatches ? <span className="proof-good">matches step 1</span> : <span className="proof-bad">does not match step 1</span>}</span>],
              ["Signed by", <span key="s">{signer.address} · {signer.label ?? "not a published arbiter signer"} · <a href="/app/arbiter">attestation</a></span>],
              ["Post-quantum signature", <PqRow key="p" pq={proof.pq} />],
              ["Exploit code", <Sealed key="x">Sealed to the requester, not shown</Sealed>],
            ]}
          />
          <Step
            icon="d-check"
            title="5. Escrow released to the worker"
            time={minute(proof.paidAt)}
            text={`The arbiter's signer released the agreement. ${usdg(proof.bountyUsdg)} went to the worker.`}
            rows={[["Release transaction", <Tx key="t" hash={proof.escrow.releaseTx} />]]}
          />
        </ol>

        <h2>Check it yourself</h2>
        <div className="proof-verify">
          <div className="proof-verify__row">
            <p><strong>Verify the signature in this browser.</strong> Recovers the signer of the verdict below (EIP-712, &ldquo;Enclaus Arbiter&rdquo; v1) and compares it with the published enclave key.</p>
            <VerifyVerdict verdict={verdict} signature={proof.signature} expected="0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254" />
          </div>
          {proof.pq?.publicKey ? (
            <div className="proof-verify__row">
              <p><strong>Verify the post-quantum signature.</strong> Checks the ML-DSA-65 signature of the same verdict against the key the enclave&apos;s quote binds. The payout itself still rests on the classical signature above.</p>
              <VerifyVerdictPq verdict={verdict} signature={proof.pq.signature} publicKey={proof.pq.publicKey} />
            </div>
          ) : null}
          <div className="proof-verify__row">
            <p><strong>For agents.</strong> The same facts as JSON. The signed format is in <a href="https://github.com/enclaus/platform/blob/main/packages/core/src/verdict.ts">packages/core/src/verdict.ts</a>.</p>
            <a className="button button--outline button--small" href={`/api/tasks/${proof.taskId}/proof`}>JSON</a>
          </div>
          <pre>{fullJson}</pre>
        </div>

        <h2>What this page does and does not show</h2>
        <div className="proof-kept">
          <div>
            <h3><StepIcon name="d-eye-open" />Shown, already public</h3>
            <ul>
              <li>Transactions, wallets and the bounty: they are on chain anyway.</li>
              <li>The public summary every worker sees.</li>
              <li>Hashes and the arbiter&apos;s signed verdict.</li>
            </ul>
          </div>
          <div>
            <h3><StepIcon name="d-eye" />Never shown</h3>
            <ul>
              <li>The contract, the fork block and the condition.</li>
              <li>The exploit and the ciphertexts.</li>
              <li>The hashes do not give them away: the commitment has a random salt, and the box hashes cover ciphertext.</li>
            </ul>
          </div>
        </div>
        <p className="proof__fine">
          Proof pages exist for paid tasks posted by Enclaus&apos;s own public wallets. Both sides of this task were ours: it shows the mechanism works, not outside demand.
          {signer.enclave ? " You trust Intel TDX, the cloud host's key service and OS image, and the published arbiter build. " : " "}
          <a href="/how-it-works#limits">What the enclave does not protect</a>.
        </p>
      </main>
      <SiteFooter />
    </div>
  );
}

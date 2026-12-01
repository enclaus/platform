import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { type Attestation, arbiterAttestation } from "@/lib/api";

export const metadata: Metadata = { title: "Arbiter" };
export const dynamic = "force-dynamic";

const REPO = "https://github.com/enclaus/platform/blob/main";

async function load(): Promise<{ arbiter: Attestation | null; error?: string }> {
  try {
    return { arbiter: await arbiterAttestation() };
  } catch (error) {
    return { arbiter: null, error: (error as Error).message };
  }
}

export default async function ArbiterPage() {
  const { arbiter, error } = await load();
  const enclave = arbiter?.mode === "TDX";
  return (
    <>
      <PageHead
        eyebrow="Trust"
        title="Arbiter"
        lead="The only key that can release a bounty. It is made inside an Intel TDX enclave and never leaves it. Enclaus checks the enclave's attestation before anything is sealed to it."
        right={arbiter ? <span className={enclave ? "status status--pass" : "status status--wait"}>{enclave ? "Intel TDX" : arbiter.mode}</span> : <span className="status status--fail">Not verified</span>}
      />
      <section className="block">
        <div className="block__head"><h2>Attestation</h2></div>
        {arbiter ? (
          <dl className="kv">
            <div><dt>Mode</dt><dd>{enclave ? "Intel TDX enclave on Phala Cloud" : arbiter.mode}</dd></div>
            {enclave ? <div><dt>Intel TCB status</dt><dd>{arbiter.tcbStatus ?? "-"}</dd></div> : null}
            {arbiter.verifiedAt ? <div><dt>Last verified by Enclaus</dt><dd>{new Date(arbiter.verifiedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</dd></div> : null}
            <div><dt>Signer</dt><dd><code>{arbiter.signer}</code></dd></div>
            <div><dt>Sealing key</dt><dd><code>{arbiter.sealingPublicKey}</code></dd></div>
            {arbiter.composeHash ? <div><dt>Build (compose hash)</dt><dd><code>{arbiter.composeHash}</code></dd></div> : null}
          </dl>
        ) : (
          <p className="hint">{error ?? "The arbiter could not be checked right now."} Nothing is sealed to an arbiter whose attestation does not verify.</p>
        )}
      </section>
      <section className="block">
        <div className="block__head"><h2>Check it yourself</h2></div>
        <p className="hint">
          The full attestation (Intel TDX quote, event log, deployed setup) is at <a href="/api/arbiter">/api/arbiter</a>. Run{" "}
          <a href={`${REPO}/scripts/verify-arbiter.ts`}>scripts/verify-arbiter.ts</a> from the public repo against it, and compare the build with{" "}
          <a href={`${REPO}/arbiter/phala/PUBLISHED.md`}>the published list</a>. The enclave is stopped when idle and started for each task, so a first check can take about a minute.
        </p>
        <p className="hint">
          Limits: the keys belong to the enclave app, not to one build, so a new build we deploy gets the same keys (each build's hash is public, but upgrades are not yet enforced on chain). You trust Intel TDX and Phala's key service. The Kestrel scan API does not run in an enclave.
        </p>
      </section>
    </>
  );
}

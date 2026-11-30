import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";

export const metadata: Metadata = { title: "Arbiter" };

export default function ArbiterPage() {
  return (
    <>
      <PageHead
        eyebrow="Trust"
        title="Arbiter"
        lead="The only key that can release a bounty. It will live inside an Intel TDX enclave; until then it runs simulated, and says so."
        right={<span className="status status--wait">Simulated</span>}
      />
      <section className="block">
        <div className="block__head"><h2>Status</h2></div>
        <p className="hint">The live attestation (public keys, signer, and later the Intel TDX quote) is wired in a later step of this session.</p>
      </section>
    </>
  );
}

import type { Metadata } from "next";
import { HolderPass } from "@/components/HolderPass";
import { PageHead } from "@/components/PageHead";

export const metadata: Metadata = { title: "Holder pass" };

/** Free Kestrel scans for token holders: make the one-signature pass that a scan request carries. */
export default function HolderPage() {
  return (
    <>
      <PageHead
        eyebrow="Token"
        title="Holder pass"
        lead="Holders of the Enclaus token get a few free Kestrel scans a day. Sign once with the wallet that holds the token, and send the pass with a scan instead of paying."
      />
      <HolderPass />
    </>
  );
}

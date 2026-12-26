import type { Metadata } from "next";
import { AddressScan } from "@/components/AddressScan";
import { PageHead } from "@/components/PageHead";

export const metadata: Metadata = { title: "Scan a contract" };

/** Free Kestrel scan of a deployed, verified contract by address. No wallet needed. */
export default function ScanPage() {
  return (
    <>
      <PageHead
        eyebrow="Kestrel"
        title="Scan a deployed contract"
        lead="Paste the address of a verified contract on Robinhood Chain. Kestrel fetches its public source and tries to actually break it on a fresh local chain; if one works, you see what broke and which functions, never the exploit code. The source is already public, so this scan runs on our server, not in an enclave."
      />
      <AddressScan />
    </>
  );
}

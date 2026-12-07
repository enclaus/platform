import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { PrecheckClient } from "@/components/PrecheckClient";

export const metadata: Metadata = { title: "Private pre-check" };

/** Ask an AI model about a contract before you seal a task. Encrypted in the browser, not linked from the menu yet. */
export default function PrecheckPage() {
  return (
    <>
      <PageHead
        eyebrow="Pre-check"
        title="Private pre-check"
        lead="Paste a Solidity contract and ask a model about it. Your messages are encrypted in your browser to the attested enclave that runs the model, and the answer is decrypted here. Our server serves this page; with the free messages it also passes the encrypted message on, and cannot read it."
      />
      <PrecheckClient />
    </>
  );
}

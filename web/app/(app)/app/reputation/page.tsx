import type { Metadata } from "next";
import { PageHead, StateBox } from "@/components/PageHead";

export const metadata: Metadata = { title: "Reputation" };

export default function ReputationPage() {
  return (
    <>
      <PageHead eyebrow="Trust" title="Reputation" />
      <StateBox eyebrow="No reputation lines yet" title="Nothing here yet">
        <p>One public line per settled task, written to the ERC-8004 Reputation Registry.</p>
      </StateBox>
    </>
  );
}

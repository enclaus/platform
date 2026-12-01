import type { Metadata } from "next";
import Link from "next/link";
import { PageHead, StateBox } from "@/components/PageHead";

export const metadata: Metadata = { title: "Reputation" };

export default function ReputationPage() {
  return (
    <>
      <PageHead eyebrow="Trust" title="Reputation" />
      <StateBox eyebrow="Not built yet" title="Planned, not live">
        <p>
          The plan is one public line per settled task in the ERC-8004 Reputation Registry. Nothing is written there yet. Until then, the record is on chain and in the app:
          each task page shows its signed verdict and its release transaction, and <Link href="/app/workers">Workers</Link> lists who has been paid.
        </p>
      </StateBox>
    </>
  );
}

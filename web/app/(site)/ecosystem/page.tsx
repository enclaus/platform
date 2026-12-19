// Public ecosystem page: the prototype's markup with the approved entries filled in from D1
// (lib/ecosystem.ts), so an approval shows without a deploy. Nothing pending or private is read.
import type { Metadata } from "next";
import { SitePage } from "@/components/SitePage";
import { ecosystem, ecosystemEmpty } from "@/content/site-pages";
import { approvedEntries } from "@/lib/ecosystem";
import { ecosystemPageHtml } from "@/lib/ecosystem-html";
import { database } from "@/lib/env";

export const metadata: Metadata = {
  title: "Ecosystem",
  description: "Projects on Robinhood Chain that run Enclaus checks. Add yours, and let's make the chain safer together.",
};
export const dynamic = "force-dynamic";

export default async function EcosystemPage() {
  const entries = await approvedEntries(database());
  return <SitePage html={ecosystemPageHtml(ecosystem, ecosystemEmpty, entries)} />;
}

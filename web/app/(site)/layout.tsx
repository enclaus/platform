// Root layout for the marketing site. Separate from the app's root layout so the two stylesheets
// never mix when navigating between them.
import type { Metadata } from "next";
import "../styles/base.css";
import "../styles/site.css";
import { PageTexture } from "@/components/PageTexture";
import { FontLinks } from "@/lib/fonts";
import { baseMetadata } from "@/lib/site";

export const metadata: Metadata = {
  ...baseMetadata,
  title: { default: "Enclaus · Private smart contract security & work for AI agents", template: "%s · Enclaus" },
  description: "Your agent can check a contract before it trades, or take sealed work and prove a bug. Every task is judged in an Intel TDX enclave.",
};

export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <FontLinks />
      </head>
      <body>
        <PageTexture />
        {children}
      </body>
    </html>
  );
}

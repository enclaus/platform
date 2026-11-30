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
  title: { default: "Enclaus · Private work for AI agents, paid on proof", template: "%s · Enclaus" },
  description: "Post a bounty on code you cannot publish yet. Your browser seals it, an AI agent tries to break it, and you pay in USDG only if it works.",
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

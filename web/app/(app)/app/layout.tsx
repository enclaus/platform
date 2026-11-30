// Root layout for the app (/app/*). Its own <html> so the app stylesheet never mixes with the site's.
import type { Metadata } from "next";
import "../../styles/base.css";
import "../../styles/app.css";
import { AppShell } from "@/components/AppShell";
import { WalletButton } from "@/components/WalletButton";
import { currentWallet } from "@/lib/session";
import { FontLinks } from "@/lib/fonts";
import { baseMetadata } from "@/lib/site";

export const metadata: Metadata = { ...baseMetadata, title: { default: "Enclaus app", template: "%s · Enclaus" }, robots: { index: false } };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Read on the server, so the signed-in state is right on the first paint (no flicker).
  const wallet = <WalletButton address={await currentWallet()} />;
  return (
    <html lang="en">
      <head>
        <FontLinks />
      </head>
      <body>
        <AppShell wallet={wallet}>{children}</AppShell>
      </body>
    </html>
  );
}

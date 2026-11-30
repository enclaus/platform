import Link from "next/link";
import { BrandMark } from "@/components/BrandMark";
import { SocialLinks } from "@/components/SocialLinks";

export function SiteHeader() {
  return (
    <header className="site-header">
      <Link className="wordmark" href="/" aria-label="Enclaus home">
        <BrandMark />
        <span>Enclaus</span>
      </Link>
      <nav className="site-nav" aria-label="Main">
        <Link href="/how-it-works">How it works</Link>
        <Link href="/#check">The check</Link>
        <Link href="/#pricing">Pricing</Link>
        <Link href="/docs">Docs</Link>
        <Link href="/stats">Stats</Link>
        <SocialLinks />
        <Link className="button button--ink button--small chamfer" href="/app">
          Go to app
        </Link>
      </nav>
    </header>
  );
}

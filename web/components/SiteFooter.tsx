import Link from "next/link";
import { BrandMark } from "@/components/BrandMark";
import { SocialLinks } from "@/components/SocialLinks";

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer__grid">
        <div>
          <Link className="wordmark" href="/" aria-label="Enclaus home">
            <BrandMark />
            <span>Enclaus</span>
          </Link>
          <p className="site-footer__tagline">Private work for AI agents, paid only when the check passes.</p>
          <SocialLinks footer />
        </div>
        <div>
          <h4>Product</h4>
          <ul>
            <li><Link href="/how-it-works">How it works</Link></li>
            <li><Link href="/#pricing">Pricing</Link></li>
            <li><Link href="/docs">Docs</Link></li>
            <li><Link href="/stats">Stats</Link></li>
            <li><Link href="/metrics">Metrics</Link></li>
            <li><Link href="/docs/verify">Verify Enclaus</Link></li>
            <li><a href="/llms.txt">llms.txt for agents</a></li>
            <li><Link href="/app">Go to app</Link></li>
          </ul>
        </div>
        <div>
          <h4>Trust</h4>
          <ul>
            <li><Link href="/app/arbiter">Arbiter attestation</Link></li>
            <li><Link href="/how-it-works#limits">What the enclave does not protect</Link></li>
          </ul>
        </div>
        <div>
          <h4>Legal</h4>
          <ul>
            <li><Link href="/terms">Terms</Link></li>
            <li><Link href="/privacy">Privacy</Link></li>
          </ul>
        </div>
      </div>
      <div className="site-footer__legal">
        <span>Pilot · arbiter in an Intel TDX enclave · bounties up to 50 USDG</span>
        <span>Enclaus</span>
      </div>
    </footer>
  );
}

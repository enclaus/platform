import { CopyTextEffects } from "@/components/CopyTextEffects";
import { LandingEffects } from "@/components/LandingEffects";
import { SitePage } from "@/components/SitePage";
import { landing } from "@/content/site-pages";
import { withLandingToken } from "@/lib/token";

// Rendered per request: the token block reads the TOKEN_ADDRESS secret, which only exists at run time.
export const dynamic = "force-dynamic";

export default function LandingPage() {
  return (
    <SitePage html={withLandingToken(landing)}>
      <LandingEffects />
      <CopyTextEffects />
    </SitePage>
  );
}

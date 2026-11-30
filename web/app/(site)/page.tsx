import { LandingEffects } from "@/components/LandingEffects";
import { SitePage } from "@/components/SitePage";
import { landing } from "@/content/site-pages";

export default function LandingPage() {
  return (
    <SitePage html={landing}>
      <LandingEffects />
    </SitePage>
  );
}

import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

const nextConfig: NextConfig = {
  // @enclaus/core ships TypeScript source (no build step), so Next compiles it.
  transpilePackages: ["@enclaus/core", "@enclaus/escrow"],
  poweredByHeader: false,
};

export default nextConfig;

// Gives `next dev` access to the Cloudflare bindings (D1, R2) declared in wrangler.jsonc.
initOpenNextCloudflareForDev();

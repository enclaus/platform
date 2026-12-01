import { defineConfig } from "tsup";

// One self-contained package: the workspace's core and escrow code is bundled in; viem and the
// quote verifier stay normal dependencies.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  clean: true,
  dts: { resolve: [/^@enclaus\//] },
  noExternal: [/^@enclaus\//],
});

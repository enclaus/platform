import { defineConfig } from "tsup";

// One self-contained package: the workspace's kestrel, runner and core code is bundled in; viem and
// OpenZeppelin's contracts stay normal dependencies (OpenZeppelin's .sol files are read at scan time).
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  clean: true,
  dts: { resolve: [/^@enclaus\//] },
  noExternal: [/^@enclaus\//],
});

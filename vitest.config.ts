import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "arbiter/test/**/*.test.ts", "scan-api/test/**/*.test.ts", "web/test/**/*.test.ts"],
    // packages/mortise-check runs its own tests with node:test (npm test in that folder).
    exclude: ["packages/mortise-check/**", "**/node_modules/**"],
  },
});

// flattenSources: a verified multi-file contract is flattened into one self-contained source that
// compiles, so the single-file scan pipeline can take it. Needs forge on PATH.
import { describe, expect, it } from "vitest";
import { compile, flattenSources, removeWorkdir } from "../src/index.ts";

const TIMEOUT = 120_000;

const TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Token { mapping(address => uint256) public balanceOf; function mint(address to, uint256 a) external { balanceOf[to] += a; } }
`;
const VAULT = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import "./Token.sol";
contract Vault { Token public token; constructor() { token = new Token(); } function drain() external { token.mint(msg.sender, 1e18); } }
`;

describe("flattenSources", () => {
  it("flattens a two-file contract into one source that compiles", { timeout: TIMEOUT }, async () => {
    const flat = await flattenSources({ "Vault.sol": VAULT, "Token.sol": TOKEN }, "Vault.sol");
    expect(flat.ok, flat.ok ? "" : flat.message).toBe(true);
    if (!flat.ok) return;
    try {
      // The flattened source holds both contracts and no leftover import line.
      expect(flat.source).toContain("contract Vault");
      expect(flat.source).toContain("contract Token");
      expect(flat.source).not.toMatch(/^\s*import\s/m);
      // Wrap it in a Scenario and confirm the single-file compiler takes it.
      const scenario = `${flat.source}\ncontract Scenario { Vault public v = new Vault(); function target() external view returns (address) { return address(v); } }\n`;
      const compiled = await compile(scenario, "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n");
      expect(compiled.ok, compiled.ok ? "" : compiled.message).toBe(true);
      await removeWorkdir(compiled.workdir);
    } finally {
      await removeWorkdir(flat.workdir);
    }
  });

  it("reports a clear failure when an import cannot be resolved", { timeout: TIMEOUT }, async () => {
    const bad = `// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\nimport "nonexistent/Missing.sol";\ncontract A {}\n`;
    const flat = await flattenSources({ "A.sol": bad }, "A.sol");
    expect(flat.ok).toBe(false);
    await removeWorkdir(flat.workdir);
  });
});

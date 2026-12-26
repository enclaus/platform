// flattenSources: a verified multi-file contract is flattened into one self-contained source that
// compiles, so the single-file scan pipeline can take it. Needs forge on PATH.
import { describe, expect, it } from "vitest";
import { basesFirst, compile, flattenSources, removeWorkdir } from "../src/index.ts";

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

describe("basesFirst (forge flatten with circular imports can put a base below its derived contract)", () => {
  const OUT_OF_ORDER = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice The pool. Its bases come later, as forge flatten wrote it.
interface IPool is IFees, IClaims { function swap() external; }

// a "contract Fake is X {" inside a comment must not move
error Bad();

interface IFees { function fee() external view returns (uint24); }
abstract contract Base { string internal tag = "contract Fake is IPool {"; }
interface IClaims { function claim() external; }
contract Pool is Base, IPool { function swap() external {} function fee() external pure returns (uint24) { return 3; } function claim() external {} }
`;

  it("moves bases up and leaves the rest where it was", async () => {
    const fixed = basesFirst(OUT_OF_ORDER);
    expect(fixed.indexOf("interface IFees")).toBeLessThan(fixed.indexOf("interface IPool"));
    expect(fixed.indexOf("interface IClaims")).toBeLessThan(fixed.indexOf("interface IPool"));
    expect(fixed.indexOf("/// @notice The pool.")).toBe(fixed.indexOf("interface IPool") - "/// @notice The pool. Its bases come later, as forge flatten wrote it.\n".length);
    expect(fixed).toContain("error Bad();");
    expect(fixed.length).toBe(OUT_OF_ORDER.length);
    const before = await compile(OUT_OF_ORDER + "\ncontract Scenario { function target() external view returns (address) { return address(0); } }\n", "pragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n");
    await removeWorkdir(before.workdir);
    expect(before.ok).toBe(false);
    const after = await compile(fixed + "\ncontract Scenario { function target() external view returns (address) { return address(0); } }\n", "pragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n");
    await removeWorkdir(after.workdir);
    expect(after.ok).toBe(true);
  }, TIMEOUT);

  it("returns a source already in order unchanged", () => {
    const ordered = "pragma solidity 0.8.24;\ninterface A {}\ncontract B is A {}\n";
    expect(basesFirst(ordered)).toBe(ordered);
  });
});

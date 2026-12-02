// OpenZeppelin Contracts (v5) imports resolve, so contracts written the usual way compile.
// Agents on the scan API often send such contracts; before this they were refused at compile.
// Needs forge + anvil.
import { describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";

const NO_OP_EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";

describe("OpenZeppelin imports", () => {
  it("compiles a contract that imports OpenZeppelin ERC20 and Ownable", async () => {
    const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
contract RewardToken is ERC20, Ownable {
  constructor() ERC20("Reward", "RWD") Ownable(msg.sender) {}
  function mint(address to, uint256 amount) external { _mint(to, amount); }
}
contract Scenario { address t; constructor() { t = address(new RewardToken()); } function target() external view returns (address) { return t; } }`;
    const result = await compile(source, NO_OP_EXPLOIT);
    expect(result.ok).toBe(true);
  }, 240_000);

  it("blames the target, not a tool error, when an import does not exist", async () => {
    const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/does/not/Exist.sol";
contract Scenario { function target() external view returns (address) { return address(0); } }`;
    const result = await compile(source, NO_OP_EXPLOIT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("target");
  }, 240_000);
});

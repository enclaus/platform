// ERC-20 funds-leave on the real runner: tokens bought or minted for a deposit are not a theft
// (the arbiter gap found 2026-12-07, docs/kestrel-realworld.md); tokens taken for nothing still are.
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { checkTask } from "../src/index.ts";

const TOKEN = `
contract Token {
    mapping(address => uint256) public balanceOf;
    address public minter;
    constructor() { minter = msg.sender; }
    function mint(address to, uint256 amount) external { require(msg.sender == minter, "minter"); balanceOf[to] += amount; }
    function openMint(address to, uint256 amount) external { balanceOf[to] += amount; }
}`;

// A correct sale: 1 token per wei paid. Only openMint (when called directly on the token) is a bug.
const SALE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
${TOKEN}
contract Sale {
    Token public token = new Token();
    function buy() external payable { token.mint(msg.sender, msg.value); }
}
contract Scenario {
    Sale public deployed = new Sale();
    function target() external view returns (address) { return address(deployed); }
}
`;

const condition: Condition = { template: "funds-leave", asset: { kind: "erc20", getter: "token()" } };
const exploit = (body: string) => `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
interface ISale { function buy() external payable; function token() external view returns (address); }
interface IToken { function openMint(address to, uint256 amount) external; }
contract Exploit { function run(address target) external { ${body} } receive() external payable {} }
`;
const target = { kind: "source" as const, source: SALE, scenarioEth: "0" };

describe("ERC-20 funds-leave", () => {
  it("buying the token at the sale's price is not a theft", { timeout: 180_000 }, async () => {
    const verdict = await checkTask({ target, condition, exploitSource: exploit("ISale(target).buy{value: 1 ether}();") });
    expect(verdict.outcome, verdict.message).toBe("condition-false");
  });

  it("tokens taken for nothing still count", { timeout: 180_000 }, async () => {
    const verdict = await checkTask({ target, condition, exploitSource: exploit("IToken(ISale(target).token()).openMint(address(this), 1000);") });
    expect(verdict.outcome, verdict.message).toBe("condition-true");
  });
});

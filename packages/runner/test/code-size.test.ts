// A target bigger than 24 KB when built without the optimizer, as large live contracts (routers,
// EntryPoint, position managers) are: they fit on chain only as deployed, optimized. Scans lift the local
// chain's code size limit; the arbiter's checks keep it, until a release says otherwise.
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { checkTask } from "../src/index.ts";

// A string constant in runtime code: 26,000 bytes, over the 24,576-byte limit.
const BIG = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Big {
    function blob() external pure returns (string memory) { return "${"x".repeat(26_000)}"; }
}
contract Scenario {
    Big public deployed = new Big();
    function target() external view returns (address) { return address(deployed); }
}
`;
const EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
const CONDITION: Condition = { template: "funds-leave", asset: { kind: "eth" } } as Condition;

describe("code size limit", () => {
  it("cannot deploy a 26 KB target on the arbiter's chain, and can on a scan's", async () => {
    // The Scenario reverts on the arbiter's chain, as a 24 KB+ contract does on any real chain.
    await expect(checkTask({ target: { kind: "source", source: BIG, scenarioEth: "0" }, condition: CONDITION, exploitSource: EXPLOIT })).rejects.toThrow(/reverted/);
    const scan = await checkTask({ target: { kind: "source", source: BIG, scenarioEth: "0" }, condition: CONDITION, exploitSource: EXPLOIT, viaIrRetry: true });
    expect(scan.outcome).toBe("condition-false");
  }, 180_000);
});

// A target that only builds with the IR pipeline ("Stack too deep" in the plain build), as large live
// routers do. Scans retry with --via-ir; the arbiter's checks do not, until a release says so.
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { checkTask, compile, removeWorkdir } from "../src/index.ts";

// 17 locals live at once: one more than the plain code generator can reach.
const DEEP = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Deep {
    uint256 public total;
    function mix(uint256 a, uint256 b, uint256 c, uint256 d, uint256 e, uint256 f, uint256 g, uint256 h, uint256 i) external {
        uint256 j = a + b; uint256 k = c + d; uint256 l = e + f; uint256 m = g + h; uint256 n = i + a;
        uint256 o = j * k; uint256 p = l * m; uint256 q = n * o;
        total = a + b + c + d + e + f + g + h + i + j + k + l + m + n + o + p + q;
    }
}
contract Scenario {
    Deep public deployed = new Deep();
    function target() external view returns (address) { return address(deployed); }
}
`;
const EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
const CONDITION: Condition = { template: "funds-leave", asset: { kind: "eth" } } as Condition;

describe("via-ir retry", () => {
  it("fails the plain build, and builds with the retry", async () => {
    const plain = await compile(DEEP, EXPLOIT);
    await removeWorkdir(plain.workdir);
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.message).toMatch(/Stack too deep/);
    const retried = await compile(DEEP, EXPLOIT, undefined, { viaIrRetry: true });
    await removeWorkdir(retried.workdir);
    expect(retried.ok).toBe(true);
  }, 120_000);

  it("leaves the arbiter's check as it was: no flag, no retry", async () => {
    const verdict = await checkTask({ target: { kind: "source", source: DEEP, scenarioEth: "0" }, condition: CONDITION, exploitSource: EXPLOIT });
    expect(verdict.outcome).toBe("invalid-task");
    const scan = await checkTask({ target: { kind: "source", source: DEEP, scenarioEth: "0" }, condition: CONDITION, exploitSource: EXPLOIT, viaIrRetry: true });
    expect(scan.outcome).not.toBe("invalid-task");
  }, 120_000);
});

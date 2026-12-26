// Integration test: the real Foundry toolchain against the fixtures in /fixtures.
// Every vulnerable target must give "condition-true", every fixed twin "condition-false".
// Needs forge and anvil on PATH. The first run may download solc versions.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { keccak256, toBytes } from "viem";
import { checkTask, probeStorage } from "../src/index.ts";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures");
const CASES = ["reentrancy", "unprotected-init", "missing-access", "bonus-drain", "old-underflow"];
const TIMEOUT = 240_000;

const read = (name: string, file: string) => readFileSync(path.join(FIXTURES, name, file), "utf8");
const caseOf = (name: string) => JSON.parse(read(name, "case.json")) as { condition: Condition; scenarioEth: string };

describe.each(CASES)("fixture %s", (name) => {
  const { condition, scenarioEth } = caseOf(name);
  const exploitSource = read(name, "Exploit.sol");

  it("vulnerable target: condition true in both runs", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({ target: { kind: "source", source: read(name, "Vulnerable.sol"), scenarioEth }, condition, exploitSource });
    expect(verdict.outcome, verdict.message).toBe("condition-true");
    expect(verdict.runs).toHaveLength(2);
    expect(verdict.runs.map((run) => run.conditionTrue)).toEqual([true, true]);
  });

  it("safe target: condition false", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({ target: { kind: "source", source: read(name, "Safe.sol"), scenarioEth }, condition, exploitSource });
    expect(verdict.outcome, verdict.message).toBe("condition-false");
  });
});

describe("edge cases", () => {
  const vulnerable = read("reentrancy", "Vulnerable.sol");
  const { condition, scenarioEth } = caseOf("reentrancy");

  it("an exploit that does not compile is invalid, not a crash", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({
      target: { kind: "source", source: vulnerable, scenarioEth },
      condition,
      exploitSource: "pragma solidity 0.8.24; contract Exploit { function run(address t) external { this is not solidity } }",
    });
    expect(verdict.outcome).toBe("invalid-exploit");
  });

  it("flag-flips reads a bool view: an open lock is condition-true, a guarded one false, an unlocked start invalid", { timeout: TIMEOUT }, async () => {
    const lock = (guarded: boolean, startLocked = true) => `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Lock {
    bool public locked = ${startLocked};
    address public immutable keeper = msg.sender;
    function open() external { ${guarded ? "require(msg.sender == keeper);" : ""} locked = false; }
}
contract Scenario {
    Lock public immutable t = new Lock();
    function target() external view returns (address) { return address(t); }
}
`;
    const exploitSource = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Exploit { function run(address target) external { (bool ok, ) = target.call(abi.encodeWithSignature("open()")); ok; } }
`;
    const condition: Condition = { template: "flag-flips", getter: "locked()", to: false };
    const run = (source: string) => checkTask({ target: { kind: "source", source, scenarioEth: "0" }, condition, exploitSource });
    expect((await run(lock(false))).outcome).toBe("condition-true");
    expect((await run(lock(true))).outcome).toBe("condition-false");
    expect((await run(lock(false, false))).outcome).toBe("invalid-task");
  });

  it("probeStorage reads the deployed target's storage words, slot 0 first", { timeout: TIMEOUT }, async () => {
    const source = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Box {
    uint256 public count = 7;
    bytes32 private secret = keccak256("enclaus-probe");
}
contract Scenario {
    Box public immutable t = new Box();
    function target() external view returns (address) { return address(t); }
}
`;
    const words = await probeStorage(source, "0", 3);
    expect(words.map((w) => BigInt(w))).toEqual([7n, BigInt(keccak256(toBytes("enclaus-probe"))), 0n]);
  });

  it("a task whose condition is already true at the start is invalid", { timeout: TIMEOUT }, async () => {
    // assets (11 ETH) <= liabilities (10 ETH) is false before any exploit, so "breaking" it means nothing.
    const verdict = await checkTask({
      target: { kind: "source", source: read("bonus-drain", "Safe.sol"), scenarioEth: "11" },
      condition: { template: "invariant", lhs: "assets()", op: "<=", rhs: "liabilities()" },
      exploitSource: read("bonus-drain", "Exploit.sol"),
    });
    expect(verdict.outcome).toBe("invalid-task");
  });

  it("an exploit that tries Foundry cheat codes gains nothing on anvil", { timeout: TIMEOUT }, async () => {
    // Calls vm.deal(address(this), 1000 ether) on the cheat-code address. Inside a Foundry test this
    // would fake a profit; on a plain chain that address holds no code and nothing happens.
    const cheat = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Exploit {
    function run(address) external {
        address cheats = address(uint160(uint256(keccak256("hevm cheat code"))));
        (bool ok,) = cheats.call(abi.encodeWithSignature("deal(address,uint256)", address(this), 1000 ether));
        ok;
    }
}`;
    const verdict = await checkTask({ target: { kind: "source", source: read("reentrancy", "Safe.sol"), scenarioEth }, condition, exploitSource: cheat });
    expect(verdict.outcome).toBe("condition-false");
  });
});

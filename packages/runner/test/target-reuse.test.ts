// Scans build the target once and only the exploit per candidate (reuseTargetBuild). The verdicts must
// be the same as with the full build every time, including when the exploit does not stand alone.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { checkTask, checkTaskAny } from "../src/index.ts";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures");
const read = (name: string, file: string) => readFileSync(path.join(FIXTURES, name, file), "utf8");
const caseOf = (name: string) => JSON.parse(read(name, "case.json")) as { condition: Condition; scenarioEth: string };
const TIMEOUT = 240_000;

describe("target build reuse (scans only)", () => {
  const { condition, scenarioEth } = caseOf("reentrancy");
  const vulnerable = read("reentrancy", "Vulnerable.sol");
  const exploitSource = read("reentrancy", "Exploit.sol");

  it("gives the same verdicts as a full build, twice in a row from the kept build", { timeout: TIMEOUT }, async () => {
    for (let i = 0; i < 2; i++) {
      const hit = await checkTaskAny({ target: { kind: "source", source: vulnerable, scenarioEth }, conditions: [condition], exploitSource, viaIrRetry: true, reuseTargetBuild: true });
      expect(hit.outcome, hit.message).toBe("condition-true");
    }
    const safe = await checkTask({ target: { kind: "source", source: read("reentrancy", "Safe.sol"), scenarioEth }, condition, exploitSource, viaIrRetry: true, reuseTargetBuild: true });
    expect(safe.outcome, safe.message).toBe("condition-false");
  });

  it("still calls a target that does not compile a broken task, also from the kept result", { timeout: TIMEOUT }, async () => {
    const broken = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return nope; } }\n";
    for (let i = 0; i < 2; i++) {
      const verdict = await checkTaskAny({ target: { kind: "source", source: broken, scenarioEth: "0" }, conditions: [condition], exploitSource, viaIrRetry: true, reuseTargetBuild: true });
      expect(verdict.outcome).toBe("invalid-task");
      expect(verdict.message).toMatch(/Target does not compile/);
    }
  });

  it("builds an exploit that imports the target together with it, as before", { timeout: TIMEOUT }, async () => {
    // Names a type from Target.sol, so it cannot build alone.
    const importing = `${exploitSource.replace("pragma solidity 0.8.24;", 'pragma solidity 0.8.24;\nimport "./Target.sol";')}\ncontract UsesTarget { Scenario private unused; }\n`;
    const verdict = await checkTaskAny({ target: { kind: "source", source: vulnerable, scenarioEth }, conditions: [condition], exploitSource: importing, viaIrRetry: true, reuseTargetBuild: true });
    expect(verdict.outcome, verdict.message).toBe("condition-true");
  });
});

describe("candidate exploits built in one forge run", () => {
  it("builds a batch up front and checks from it with the same verdict", { timeout: TIMEOUT }, async () => {
    const { prebuildExploits } = await import("../src/index.ts");
    const { condition, scenarioEth } = caseOf("reentrancy");
    const exploitSource = read("reentrancy", "Exploit.sol");
    const noop = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external { } }\n";
    expect(await prebuildExploits([exploitSource, noop])).toBe(2);
    const target = { kind: "source" as const, source: read("reentrancy", "Vulnerable.sol"), scenarioEth };
    const hit = await checkTaskAny({ target, conditions: [condition], exploitSource, viaIrRetry: true, reuseTargetBuild: true });
    expect(hit.outcome, hit.message).toBe("condition-true");
    const miss = await checkTaskAny({ target, conditions: [condition], exploitSource: noop, viaIrRetry: true, reuseTargetBuild: true });
    expect(miss.outcome, miss.message).toBe("condition-false");
  });

  it("returns 0 when one exploit in the batch does not build", { timeout: TIMEOUT }, async () => {
    const { prebuildExploits } = await import("../src/index.ts");
    const broken = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external { nope(); } }\n";
    const fine = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address t) external { t; } }\n";
    expect(await prebuildExploits([fine, broken])).toBe(0);
  });
});

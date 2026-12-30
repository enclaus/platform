// retestTask and its readings: did the exploit stop because of the fix, or because something else changed?
// The first two groups are pure; the last one runs the fixtures through the real toolchain.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAbi } from "viem";
import { describe, expect, it } from "vitest";
import type { Condition } from "@enclaus/core";
import { type RetestReport, type Verdict, removedFunctions, retestTask, scenarioTokens, summarizeReplay, summarizeRetest } from "../src/index.ts";

const verdict = (outcome: Verdict["outcome"]): Verdict => ({ outcome, message: "test", runs: [], exploitSha256: "a", targetSha256: "b", durationMs: 1 });

describe("readings", () => {
  it("one source alone never says a fix holds", () => {
    expect(summarizeReplay(verdict("condition-false"))).toMatchObject({ headline: "EXPLOIT DID NOT WORK HERE", exitCode: 4 });
    expect(summarizeReplay(verdict("condition-true")).exitCode).toBe(1);
    expect(summarizeReplay(verdict("invalid-exploit")).exitCode).toBe(2);
    expect(summarizeReplay(verdict("invalid-task")).exitCode).toBe(2);
    expect(summarizeReplay(verdict("inconsistent")).exitCode).toBe(3);
  });

  it("a retest exits 0 only when the exploit stopped", () => {
    const report = (result: RetestReport["result"], fix: Verdict | null): RetestReport => ({ result, message: "m", changes: [], control: verdict("condition-true"), fix });
    expect(summarizeRetest(report("stopped", verdict("condition-false"))).exitCode).toBe(0);
    expect(summarizeRetest(report("still-works", verdict("condition-true"))).exitCode).toBe(1);
    expect(summarizeRetest(report("not-tested", verdict("invalid-task"))).exitCode).toBe(2);
    expect(summarizeRetest(report("not-tested", verdict("inconsistent"))).exitCode).toBe(3);
    expect(summarizeRetest(report("not-comparable", verdict("condition-false"))).exitCode).toBe(4);
  });
});

describe("comparing the two sources", () => {
  it("lists functions that are gone, changed or no longer payable, and ignores added ones", () => {
    const before = { Vault: parseAbi(["function deposit() payable", "function take(uint256)", "function owner() view returns (address)", "function keep()", "receive() external payable"]) };
    const after = { Vault: parseAbi(["function deposit()", "function take(uint128)", "function owner() view returns (address)", "function keep()", "function added()"]) };
    expect(removedFunctions(before, after)).toEqual([
      "Vault: deposit() no longer accepts ETH",
      "Vault: take(uint256) is gone or has other types",
      "Vault: receive() is gone or has other types",
    ]);
    expect(removedFunctions(before, before)).toEqual([]);
  });

  it("a renamed contract counts as gone, and moving a function to another contract does not hide it", () => {
    const abi = parseAbi(["function take()"]);
    expect(removedFunctions({ Vault: abi }, { VaultV2: abi })).toEqual(["contract Vault is gone"]);
    expect(removedFunctions({ Vault: abi, Other: [] }, { Vault: [], Other: abi })).toEqual(["Vault: take() is gone or has other types"]);
  });

  it("compares the Scenario without comments and spacing, and keeps strings as they are", () => {
    const base = 'contract A { }\ncontract Scenario { string s = "a } // b"; uint x = 1; }\ncontract B { }';
    expect(scenarioTokens(base)).toBe(scenarioTokens('contract Scenario {\n  string s = "a } // b"; // note }\n  /* } */ uint   x = 1;\n}'));
    expect(scenarioTokens(base)).not.toBe(scenarioTokens(base.replace("x = 1", "x = 2")));
    expect(scenarioTokens(base)).not.toBe(scenarioTokens(base.replace("a }", "a  }")));
    expect(scenarioTokens("contract A { }")).toBeNull();
  });
});

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../fixtures");
const TIMEOUT = 240_000;
const load = (name: string) => {
  const read = (file: string) => readFileSync(path.join(FIXTURES, name, file), "utf8");
  const { condition, scenarioEth } = JSON.parse(read("case.json")) as { condition: Condition; scenarioEth: string };
  return { original: read("Vulnerable.sol"), safe: read("Safe.sol"), exploitSource: read("Exploit.sol"), condition, scenarioEth };
};

// Each retest has its own build folders and chains, so they can run side by side.
describe.concurrent("retestTask on the fixtures", () => {
  it.each(["reentrancy", "unprotected-init", "missing-access", "bonus-drain", "old-underflow"])("%s: the real fix stops the exploit", { timeout: TIMEOUT }, async (name) => {
    const { safe, ...rest } = load(name);
    const report = await retestTask({ ...rest, fixed: safe });
    expect(report, report.message).toMatchObject({ result: "stopped", changes: [] });
  });

  it("unchanged code: still works", { timeout: TIMEOUT }, async () => {
    const { safe: _safe, ...rest } = load("unprotected-init");
    expect((await retestTask({ ...rest, fixed: rest.original })).result).toBe("still-works");
  });

  it("a renamed function with the bug still there is not a fix", { timeout: TIMEOUT }, async () => {
    const { safe: _safe, ...rest } = load("unprotected-init");
    const report = await retestTask({ ...rest, fixed: rest.original.replace(/\binitialize\b/g, "initializeWallet") });
    expect(report.fix?.outcome).toBe("condition-false");
    expect(report.result).toBe("not-comparable");
    expect(report.changes).toContain("Treasury: initialize(address) is gone or has other types");
  });

  it("an exploit that never worked on the original is not tested", { timeout: TIMEOUT }, async () => {
    const { original: _original, safe, ...rest } = load("unprotected-init");
    expect(await retestTask({ ...rest, original: safe, fixed: safe })).toMatchObject({ result: "not-tested", fix: null });
  });

  it("a fixed source that does not compile is not tested", { timeout: TIMEOUT }, async () => {
    const { safe: _safe, ...rest } = load("unprotected-init");
    expect((await retestTask({ ...rest, fixed: `${rest.original}\nthis is not solidity` })).result).toBe("not-tested");
  });
});

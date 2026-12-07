// The contract hand-off from the pre-check and the chat to the sealed task form: finding Solidity in a message,
// the starting Scenario, and the one-time read from the tab's storage.
import { describe, expect, it } from "vitest";
import { PREFILL_KEY, PREFILL_MAX_AGE_MS, PREFILL_MAX_CHARS, extractSolidity, takePrefill, withScenarioStarter, writePrefill } from "../lib/task-prefill.ts";

const VAULT = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract Vault {
    mapping(address => uint256) public balances;
    function deposit() external payable { balances[msg.sender] += msg.value; }
}`;

class MemoryStore {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
}

describe("extractSolidity", () => {
  it("takes a fenced block, with or without a language tag", () => {
    expect(extractSolidity("Please review this:\n```solidity\n" + VAULT + "\n```\nThanks")).toBe(VAULT);
    expect(extractSolidity("```\n" + VAULT + "\n```")).toBe(VAULT);
  });

  it("takes the longest fenced block that has a pragma and a contract, ignoring other blocks", () => {
    const small = "pragma solidity 0.8.24;\ncontract A {}";
    const text = "```bash\nnpm test\n```\n```solidity\n" + small + "\n```\n```solidity\n" + VAULT + "\n```";
    expect(extractSolidity(text)).toBe(VAULT);
  });

  it("takes pasted code from its first SPDX or pragma line, dropping a sentence before it", () => {
    expect(extractSolidity("Can you look at this contract\n" + VAULT)).toBe(VAULT);
    expect(extractSolidity("Here it is:\npragma solidity 0.8.24;\ncontract A { }")).toBe("pragma solidity 0.8.24;\ncontract A { }");
  });

  it("returns null for prose, for a pragma with nothing declared, and for code without a pragma", () => {
    expect(extractSolidity("What is a reentrancy bug?")).toBeNull();
    expect(extractSolidity("Use pragma solidity 0.8.24 in your files.")).toBeNull();
    expect(extractSolidity("contract A { function f() external {} }")).toBeNull();
    expect(extractSolidity("```bash\npragma solidity is mentioned here\n```")).toBeNull();
  });
});

describe("withScenarioStarter", () => {
  it("appends a Scenario built around the first contract, marked as a starting point", () => {
    const out = withScenarioStarter(VAULT);
    expect(out.startsWith(VAULT)).toBe(true);
    expect(out).toContain("contract Scenario {");
    expect(out).toContain("Vault public immutable subject;");
    expect(out).toContain("subject = new Vault(/* constructor arguments, if any */);");
    expect(out).toContain("function target() external view returns (address)");
    expect(out).toContain("A starting point added when this contract was sent from the pre-check");
  });

  it("leaves a source that already has a Scenario alone, and is idempotent", () => {
    const withScenario = VAULT + "\ncontract Scenario { function target() external view returns (address) { return address(0); } }";
    expect(withScenarioStarter(withScenario)).toBe(withScenario);
    const once = withScenarioStarter(VAULT);
    expect(withScenarioStarter(once)).toBe(once);
  });

  it("skips abstract contracts, interfaces and libraries when naming the contract to attack", () => {
    const source = "pragma solidity 0.8.24;\ninterface IThing {}\nlibrary Math {}\nabstract contract Base {}\ncontract Pool is Base {}";
    expect(withScenarioStarter(source)).toContain("Pool public immutable subject;");
  });

  it("leaves a source with no contract of its own unchanged", () => {
    const source = "pragma solidity 0.8.24;\ninterface IThing {}\nlibrary Math {}";
    expect(withScenarioStarter(source)).toBe(source);
  });
});

describe("writePrefill and takePrefill", () => {
  it("hands the contract over once, then it is gone", () => {
    const store = new MemoryStore();
    expect(writePrefill(store, VAULT, "chat", 1_000)).toBe("ok");
    expect(takePrefill(store, 2_000)).toEqual({ source: VAULT, from: "chat", at: 1_000 });
    expect(takePrefill(store, 2_000)).toBeNull();
    expect(store.items.size).toBe(0);
  });

  it("refuses an empty or too long contract and writes nothing", () => {
    const store = new MemoryStore();
    expect(writePrefill(store, "   \n", "precheck")).toBe("empty");
    expect(writePrefill(store, "x".repeat(PREFILL_MAX_CHARS + 1), "precheck")).toBe("too-long");
    expect(writePrefill(store, "x".repeat(PREFILL_MAX_CHARS), "precheck")).toBe("ok");
  });

  it("ignores and removes a hand-off that is stale, from the future, damaged or the wrong shape", () => {
    const store = new MemoryStore();
    writePrefill(store, VAULT, "precheck", 1_000);
    expect(takePrefill(store, 1_000 + PREFILL_MAX_AGE_MS + 1)).toBeNull();
    expect(store.items.has(PREFILL_KEY)).toBe(false);

    writePrefill(store, VAULT, "precheck", 5_000);
    expect(takePrefill(store, 1_000)).toBeNull(); // written "in the future"

    store.setItem(PREFILL_KEY, "{not json");
    expect(takePrefill(store, 1_000)).toBeNull();
    expect(store.items.has(PREFILL_KEY)).toBe(false);

    for (const bad of [{ source: 1, from: "chat", at: 1 }, { source: VAULT, from: "elsewhere", at: 1 }, { source: "  ", from: "chat", at: 1 }, { source: VAULT, from: "chat" }]) {
      store.setItem(PREFILL_KEY, JSON.stringify(bad));
      expect(takePrefill(store, 2)).toBeNull();
    }
  });

  it("returns null when nothing was written", () => {
    expect(takePrefill(new MemoryStore())).toBeNull();
  });
});

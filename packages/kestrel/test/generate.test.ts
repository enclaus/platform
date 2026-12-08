import { describe, expect, it } from "vitest";
import { candidateProfiles, callData, functionsFromAbi, generateExploit } from "../src/index.ts";

const abi = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "setOwner", stateMutability: "nonpayable", inputs: [{ name: "who", type: "address" }], outputs: [] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "batch", stateMutability: "nonpayable", inputs: [{ name: "items", type: "uint256[]" }], outputs: [] },
  { type: "event", name: "Paid", inputs: [] },
];

describe("functionsFromAbi", () => {
  it("keeps state-changing functions it can fill, skips views, events and array inputs", () => {
    const fns = functionsFromAbi(abi, "Vault");
    expect(fns.map((f) => f.signature)).toEqual(["deposit()", "withdraw(uint256)", "setOwner(address)"]);
    expect(fns[0].payable).toBe(true);
    expect(fns[1].selector).toBe("0x2e1a7d4d");
  });
});

describe("generateExploit", () => {
  const fns = functionsFromAbi(abi, "Vault");

  it("fills arguments from the profile", () => {
    const profile = { address: "dead", amount: "one", value: "tiny", repeat: 1, reentry: null } as const;
    expect(callData(fns[2], profile)).toBe('abi.encodeWithSignature("setOwner(address)", address(0xdEaD))');
    expect(callData(fns[1], profile)).toBe('abi.encodeWithSignature("withdraw(uint256)", uint256(1))');
  });

  it("deposits with payable functions, then calls the rest in a loop, with re-entry when asked", () => {
    const source = generateExploit(fns, { address: "self", amount: "ether", value: "ether", repeat: 20, reentry: fns[1] });
    expect(source).toContain("contract Exploit");
    expect(source).toContain("function run(address target) external");
    expect(source).toContain('t.call{value: 1 ether}(abi.encodeWithSignature("deposit()"))');
    expect(source).toContain('reentry = abi.encodeWithSignature("withdraw(uint256)", uint256(1 ether));');
    expect(source).toContain("i < 20");
    expect(source).not.toContain("batch(");
  });

  it("accepts ETH sent with transfer() or send() (2,300 gas) without trying to re-enter", () => {
    // Octio's Vault (2026-12-08): withdrawAll pays with transfer(), and a receive() that read storage reverted it.
    const source = generateExploit(fns, { address: "self", amount: "ether", value: "ether", repeat: 1, reentry: null });
    expect(source).toMatch(/receive\(\) external payable \{\s+if \(gasleft\(\) > 2300\) _reenter\(\);/);
    expect(source).toMatch(/fallback\(\) external payable \{\s+if \(gasleft\(\) > 2300\) _reenter\(\);/);
  });

  it("orders plain profiles before re-entry ones, one re-entry profile per function, payable ones last", () => {
    const profiles = candidateProfiles(fns);
    expect(profiles.slice(0, 15).every((p) => p.reentry === null)).toBe(true);
    expect(profiles.slice(15).map((p) => p.reentry?.signature)).toEqual(["withdraw(uint256)", "setOwner(address)", "deposit()"]);
  });

  it("also calls payable functions as actions, without ETH (old banks mark their withdraw payable)", () => {
    const source = generateExploit(fns, { address: "self", amount: "ether", value: "ether", repeat: 1, reentry: fns[0] });
    expect(source).toContain('t.call{value: 1 ether}(abi.encodeWithSignature("deposit()"))');
    expect(source).toContain('            (ok, ) = t.call(abi.encodeWithSignature("deposit()"));');
  });
});

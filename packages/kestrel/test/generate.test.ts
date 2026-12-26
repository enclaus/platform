import { describe, expect, it } from "vitest";
import { candidateProfiles, callData, functionsFromAbi, generateExploit, profileLabel, storageProfiles, takesSignature } from "../src/index.ts";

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

describe("fixed-size bytes and narrow integers (Solidity 0.8 cases, 2026-12-20)", () => {
  const typed = [
    { type: "function", name: "enter", stateMutability: "nonpayable", inputs: [{ type: "bytes8" }], outputs: [] },
    { type: "function", name: "route", stateMutability: "nonpayable", inputs: [{ type: "bytes4" }, { type: "uint96" }, { type: "int24" }, { type: "uint8" }], outputs: [] },
    { type: "function", name: "bad", stateMutability: "nonpayable", inputs: [{ type: "bytes33" }], outputs: [] },
    { type: "function", name: "odd", stateMutability: "nonpayable", inputs: [{ type: "uint7" }], outputs: [] },
  ];

  it("keeps bytes1-bytes32 and every 8-bit integer width, and nothing that is not a Solidity type", () => {
    expect(functionsFromAbi(typed, "Gate").map((f) => f.signature)).toEqual(["enter(bytes8)", "route(bytes4,uint96,int24,uint8)"]);
  });

  it("fills them with values that compile: bytesN from a same-size uint, narrow ints through 256 bits", () => {
    const [enter, route] = functionsFromAbi(typed, "Gate");
    const profile = { address: "self", amount: "ether", value: "none", repeat: 1, reentry: null } as const;
    expect(callData(enter, profile)).toBe('abi.encodeWithSignature("enter(bytes8)", bytes8(uint64(1)))');
    expect(callData(route, profile)).toBe('abi.encodeWithSignature("route(bytes4,uint96,int24,uint8)", bytes4(uint32(1)), uint96(uint256(1 ether)), int24(int256(1 ether)), uint8(uint256(1 ether)))');
  });
});

describe("storage-word candidates (2026-12-20)", () => {
  const typed = [
    { type: "function", name: "unlock", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "bytes16" }, { type: "uint8" }, { type: "int24" }, { type: "address" }], outputs: [] },
  ];

  it("fills fixed bytes and integers from the storage word, bytesN from its first bytes", () => {
    const [unlock] = functionsFromAbi(typed, "Lock");
    const value = `0x${"ab".repeat(32)}` as const;
    const profile = { address: "self", amount: "one", value: "tiny", repeat: 1, reentry: null, word: { slot: 5, value } } as const;
    const w = `bytes32(${value})`;
    expect(callData(unlock, profile)).toBe(`abi.encodeWithSignature("unlock(bytes32,bytes16,uint8,int24,address)", ${w}, bytes16(${w}), uint8(uint256(${w})), int24(int256(uint256(${w}))), address(this))`);
    expect(profileLabel(profile)).toContain("storage=slot5");
  });

  it("does not probe storage for signature arguments: permit, or uint8 v, bytes32 r, bytes32 s", async () => {
    const sig = functionsFromAbi([
      { type: "function", name: "permit", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }], outputs: [] },
      { type: "function", name: "executeSigned", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }], outputs: [] },
    ], "Token");
    expect(sig.map(takesSignature)).toEqual([true, true]);
    expect(await storageProfiles({ source: "contract X {}", condition: { template: "role-taken", getter: "owner()" } }, sig)).toEqual([]);
    const [unlock] = functionsFromAbi(typed, "Lock");
    expect(takesSignature(unlock)).toBe(false);
  });

  it("reads no storage without a fixed-bytes input, without a source, or on a fork", async () => {
    const plainFns = functionsFromAbi(abi, "Vault");
    const [unlock] = functionsFromAbi(typed, "Lock");
    const condition = { template: "role-taken", getter: "owner()" } as const;
    expect(await storageProfiles({ source: "contract X {}", condition }, plainFns)).toEqual([]);
    expect(await storageProfiles({ condition }, [unlock])).toEqual([]);
    expect(await storageProfiles({ source: "contract X {}", condition, forkTarget: { rpcUrl: "http://127.0.0.1:1", blockNumber: 1n, address: "0x0000000000000000000000000000000000000001" } }, [unlock])).toEqual([]);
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

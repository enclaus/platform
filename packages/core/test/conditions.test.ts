import { describe, expect, it } from "vitest";
import { type Condition, isConditionTrue, isValidStartingState, validateCondition } from "../src/index.ts";

const attacker = "0x00000000000000000000000000000000000000aa";
const someoneElse = "0x00000000000000000000000000000000000000bb";

describe("validateCondition", () => {
  it("accepts the three templates", () => {
    expect(() => validateCondition({ template: "funds-leave", asset: { kind: "eth" } })).not.toThrow();
    expect(() => validateCondition({ template: "funds-leave", asset: { kind: "erc20", getter: "token()" } })).not.toThrow();
    expect(() => validateCondition({ template: "role-taken", getter: "owner()" })).not.toThrow();
    expect(() => validateCondition({ template: "invariant", lhs: "assets()", op: ">=", rhs: "liabilities()" })).not.toThrow();
  });

  it("rejects getters that are not plain no-argument views", () => {
    expect(() => validateCondition({ template: "role-taken", getter: "owner" })).toThrow(TypeError);
    expect(() => validateCondition({ template: "role-taken", getter: "owner(uint256)" })).toThrow(TypeError);
    expect(() => validateCondition({ template: "role-taken", getter: "x(); selfdestruct()" })).toThrow(TypeError);
  });

  it("rejects an asset with both an address and a getter, and unknown templates", () => {
    expect(() => validateCondition({ template: "funds-leave", asset: { kind: "erc20", address: attacker, getter: "token()" } })).toThrow(TypeError);
    expect(() => validateCondition({ template: "nope" } as unknown as Condition)).toThrow(TypeError);
  });
});

describe("isConditionTrue", () => {
  it("funds-leave: true only when the attacker ends with more", () => {
    const c: Condition = { template: "funds-leave", asset: { kind: "eth" } };
    const before = { template: "funds-leave", attackerBalance: 10n } as const;
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 31n }, attacker)).toBe(true);
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 10n }, attacker)).toBe(false);
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 9n }, attacker)).toBe(false);
  });

  it("funds-leave ERC-20: more tokens count only when the Exploit spent no ETH on balance", () => {
    const c: Condition = { template: "funds-leave", asset: { kind: "erc20", getter: "token()" } };
    const before = { template: "funds-leave", attackerBalance: 0n, attackerEth: 10n } as const;
    // Bought or deposited: tokens up, ETH down. Not a theft.
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 5n, attackerEth: 9n }, attacker)).toBe(false);
    // Tokens for nothing, or deposit then withdraw: counts.
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 5n, attackerEth: 10n }, attacker)).toBe(true);
    expect(isConditionTrue(c, before, { template: "funds-leave", attackerBalance: 5n, attackerEth: 12n }, attacker)).toBe(true);
    // No ETH reading (older details): the token rule alone, as before.
    expect(isConditionTrue(c, { template: "funds-leave", attackerBalance: 0n }, { template: "funds-leave", attackerBalance: 5n }, attacker)).toBe(true);
    // ETH asset: the ETH reading is the balance itself, nothing else applies.
    expect(isConditionTrue({ template: "funds-leave", asset: { kind: "eth" } }, { template: "funds-leave", attackerBalance: 10n }, { template: "funds-leave", attackerBalance: 11n }, attacker)).toBe(true);
  });

  it("role-taken: true only when the role points at the attacker (any letter case)", () => {
    const c: Condition = { template: "role-taken", getter: "owner()" };
    const before = { template: "role-taken", holder: someoneElse } as const;
    expect(isConditionTrue(c, before, { template: "role-taken", holder: attacker.toUpperCase().replace("0X", "0x") as `0x${string}` }, attacker)).toBe(true);
    expect(isConditionTrue(c, before, before, attacker)).toBe(false);
  });

  it("invariant: true only when the invariant stops holding", () => {
    const c: Condition = { template: "invariant", lhs: "assets()", op: ">=", rhs: "liabilities()" };
    const before = { template: "invariant", lhs: 11n, rhs: 10n } as const;
    expect(isConditionTrue(c, before, { template: "invariant", lhs: 9n, rhs: 10n }, attacker)).toBe(true);
    expect(isConditionTrue(c, before, { template: "invariant", lhs: 10n, rhs: 10n }, attacker)).toBe(false);
  });

  it("flag-flips: valid only with a bool view and a boolean to, true only when the flag ends at to", () => {
    const c: Condition = { template: "flag-flips", getter: "locked()", to: false };
    expect(() => validateCondition(c)).not.toThrow();
    expect(() => validateCondition({ template: "flag-flips", getter: "locked", to: false })).toThrow(TypeError);
    expect(() => validateCondition({ template: "flag-flips", getter: "locked()", to: "false" } as unknown as Condition)).toThrow(TypeError);
    const before = { template: "flag-flips", value: true } as const;
    expect(isConditionTrue(c, before, { template: "flag-flips", value: false }, attacker)).toBe(true);
    expect(isConditionTrue(c, before, before, attacker)).toBe(false);
    expect(isValidStartingState(c, before, attacker)).toBe(true);
    expect(isValidStartingState(c, { template: "flag-flips", value: false }, attacker)).toBe(false);
  });

  it("refuses readings from another template", () => {
    const c: Condition = { template: "role-taken", getter: "owner()" };
    expect(() => isConditionTrue(c, { template: "funds-leave", attackerBalance: 1n }, { template: "funds-leave", attackerBalance: 2n }, attacker)).toThrow(TypeError);
  });
});

describe("isValidStartingState", () => {
  it("rejects a task whose condition is already true before the exploit", () => {
    expect(isValidStartingState({ template: "role-taken", getter: "owner()" }, { template: "role-taken", holder: attacker }, attacker)).toBe(false);
    expect(isValidStartingState({ template: "invariant", lhs: "a()", op: ">=", rhs: "b()" }, { template: "invariant", lhs: 1n, rhs: 2n }, attacker)).toBe(false);
    expect(isValidStartingState({ template: "invariant", lhs: "a()", op: ">=", rhs: "b()" }, { template: "invariant", lhs: 2n, rhs: 2n }, attacker)).toBe(true);
  });
});

describe("target-loses", () => {
  const manager = "0x00000000000000000000000000000000000000cc";
  const view = (args: string[] = [`0x${"11".repeat(32)}`]): Condition => ({ template: "target-loses", measure: { kind: "view", address: manager, signature: "extsload(bytes32)", args } });
  const reading = (value: bigint) => ({ template: "target-loses" as const, value });

  it("accepts eth, erc20 and view measures", () => {
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "eth" } })).not.toThrow();
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "erc20", token: manager, holder: someoneElse }, minDrop: "1000" })).not.toThrow();
    expect(() => validateCondition(view())).not.toThrow();
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "view", address: manager, signature: "balanceOf(address,uint256)", args: [attacker, "7"] } })).not.toThrow();
  });

  it("refuses malformed measures with a readable reason", () => {
    expect(() => validateCondition(view([]))).toThrow(/takes 1 argument/);
    expect(() => validateCondition(view(["0x12"]))).toThrow(/32 bytes/);
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "view", address: manager, signature: "f(uint256[])", args: ["1"] } })).toThrow(/plain argument types/);
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "view", address: manager, signature: "f(uint8)", args: ["300"] } })).toThrow(/out of range/);
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "erc20", token: "0x12" } } as Condition)).toThrow(/token/);
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "eth" }, minDrop: "0" })).toThrow(/minDrop/);
    expect(() => validateCondition({ template: "target-loses", measure: { kind: "nft" } } as unknown as Condition)).toThrow(/measure.kind/);
  });

  it("is true only when the value drops by at least minDrop", () => {
    const c: Condition = { template: "target-loses", measure: { kind: "eth" }, minDrop: "10" };
    expect(isConditionTrue(c, reading(100n), reading(90n), attacker)).toBe(true);
    expect(isConditionTrue(c, reading(100n), reading(91n), attacker)).toBe(false);
    expect(isConditionTrue(c, reading(100n), reading(150n), attacker)).toBe(false);
    expect(isConditionTrue({ template: "target-loses", measure: { kind: "eth" } }, reading(1n), reading(0n), attacker)).toBe(true);
  });

  it("needs something to lose at the start", () => {
    const c: Condition = { template: "target-loses", measure: { kind: "eth" }, minDrop: "10" };
    expect(isValidStartingState(c, reading(10n), attacker)).toBe(true);
    expect(isValidStartingState(c, reading(9n), attacker)).toBe(false);
  });
});

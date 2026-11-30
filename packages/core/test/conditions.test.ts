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

import { describe, expect, it } from "vitest";
import { decideAccess } from "../lib/access";

const me = "0x1111111111111111111111111111111111111111" as const;
const someone = "0x00000000000000000000000000000000000000ee" as const;
const token = { address: "0x0000000000000000000000000000000000000abc" as const, minTokens: "1000" };
const facts = (whole: bigint) => ({ symbol: "ENC", decimals: 18, balance: whole * 10n ** 18n });

describe("decideAccess", () => {
  it("is open when nothing is configured", () => {
    expect(decideAccess(someone, { allowList: [], token: null }, null)).toBe(true);
  });
  it("lets the allow list in without any token", () => {
    expect(decideAccess(me, { allowList: [me.toLowerCase()], token }, null)).toBe(true);
  });
  it("lets a holder in at or above the minimum, not below", () => {
    const rules = { allowList: [me.toLowerCase()], token };
    expect(decideAccess(someone, rules, facts(1000n))).toBe(true);
    expect(decideAccess(someone, rules, facts(999n))).toBe(false);
  });
  it("refuses when the balance could not be read", () => {
    expect(decideAccess(someone, { allowList: [me.toLowerCase()], token }, null)).toBe(false);
  });
});

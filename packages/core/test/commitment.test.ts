import { describe, expect, it } from "vitest";
import { canonicalJson, randomSalt, termsCommitment } from "../src/index.ts";

const salt = `0x${"11".repeat(32)}` as const;
const terms = {
  type: "exploit-check",
  chain: 4663,
  target: "0x4f1c8e02b7a9d35c61e0f2a4b8c9d7e6f1a0a92e",
  condition: { template: "funds-leave", token: "USDG" },
  bountyUsdg: "50",
};

describe("canonicalJson", () => {
  it("sorts keys at every level so key order does not change the bytes", () => {
    const reordered = { bountyUsdg: "50", condition: { token: "USDG", template: "funds-leave" }, chain: 4663, target: terms.target, type: "exploit-check" };
    expect(canonicalJson(reordered)).toBe(canonicalJson(terms));
  });

  it("drops undefined fields and rejects values JSON cannot keep exactly", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ a: 1n })).toThrow(TypeError);
  });
});

describe("termsCommitment", () => {
  it("is deterministic for the same terms and salt", () => {
    expect(termsCommitment(terms, salt)).toBe(termsCommitment({ ...terms }, salt));
    expect(termsCommitment(terms, salt)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("changes when any term or the salt changes", () => {
    const base = termsCommitment(terms, salt);
    expect(termsCommitment({ ...terms, bountyUsdg: "49" }, salt)).not.toBe(base);
    expect(termsCommitment(terms, `0x${"22".repeat(32)}`)).not.toBe(base);
  });

  it("requires a 32-byte salt", () => {
    expect(() => termsCommitment(terms, "0x1234")).toThrow(TypeError);
  });

  it("makes random salts of 32 bytes that differ", () => {
    const a = randomSalt();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(randomSalt()).not.toBe(a);
  });
});

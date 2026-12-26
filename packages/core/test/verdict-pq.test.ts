import { describe, expect, it } from "vitest";
import { type Verdict, mlDsaKeyPairFromSeed, signVerdictPq, verdictFromJson, verdictPqBytes, verdictToJson, verifyVerdictPq } from "../src/index.ts";

const verdict: Verdict = {
  taskId: "t1",
  attempt: 2,
  outcome: "condition-true",
  termsHash: `0x${"11".repeat(32)}`,
  exploitHash: `0x${"22".repeat(32)}`,
  commitment: `0x${"33".repeat(32)}`,
  mode: "TDX",
  issuedAt: 1_790_000_000n,
  worker: "0x3333333333333333333333333333333333333333",
};

describe("ML-DSA verdict signatures", () => {
  const keys = mlDsaKeyPairFromSeed(new Uint8Array(32).fill(5));

  it("derives the same key from the same seed", () => {
    expect(mlDsaKeyPairFromSeed(new Uint8Array(32).fill(5)).publicKey).toBe(keys.publicKey);
    expect(mlDsaKeyPairFromSeed(new Uint8Array(32).fill(6)).publicKey).not.toBe(keys.publicKey);
    expect(keys.publicKey).toHaveLength(1952 * 2);
    expect(() => mlDsaKeyPairFromSeed(new Uint8Array(31))).toThrow(TypeError);
  });

  it("signs canonical bytes that survive a JSON round trip and key order", () => {
    const shuffled = verdictFromJson(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(verdictToJson(verdict)).reverse()))));
    expect(new TextDecoder().decode(verdictPqBytes(shuffled))).toBe(new TextDecoder().decode(verdictPqBytes(verdict)));
    const signature = signVerdictPq(verdict, keys.secretKey);
    expect(signature).toHaveLength(3309 * 2);
    expect(verifyVerdictPq(shuffled, signature, keys.publicKey)).toBe(true);
    expect(verifyVerdictPq(verdict, `0x${signature}`, `0x${keys.publicKey}`)).toBe(true);
  });

  it("refuses any changed field, another key, a verdict without its worker, and junk", () => {
    const signature = signVerdictPq(verdict, keys.secretKey);
    expect(verifyVerdictPq({ ...verdict, outcome: "condition-false" }, signature, keys.publicKey)).toBe(false);
    expect(verifyVerdictPq({ ...verdict, issuedAt: 1n }, signature, keys.publicKey)).toBe(false);
    const { worker: _worker, ...noWorker } = verdict;
    expect(verifyVerdictPq(noWorker, signature, keys.publicKey)).toBe(false);
    expect(verifyVerdictPq(verdict, signature, mlDsaKeyPairFromSeed(new Uint8Array(32).fill(6)).publicKey)).toBe(false);
    expect(verifyVerdictPq(verdict, "zz", keys.publicKey)).toBe(false);
    expect(verifyVerdictPq(verdict, signature.slice(2), keys.publicKey)).toBe(false);
    expect(verifyVerdictPq(verdict, signature, "")).toBe(false);
  });

  it("verifies a verdict with no worker (arbiter before 0.2.0 shape)", () => {
    const { worker: _worker, ...old } = verdict;
    expect(verifyVerdictPq(old, signVerdictPq(old, keys.secretKey), keys.publicKey)).toBe(true);
  });
});

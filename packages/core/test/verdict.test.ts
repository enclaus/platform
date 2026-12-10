import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type TaskTerms, type Verdict, commitmentOfTerms, termsCommitment, validateTerms, verdictFromJson, verdictToJson, verdictTypedData, verifyVerdict } from "../src/index.ts";

const terms = (): TaskTerms => ({
  v: 1,
  taskId: "0148",
  target: { kind: "source", source: "contract Scenario {}", scenarioEth: "20" },
  condition: { template: "funds-leave", asset: { kind: "eth" } },
  bountyUsdg: "50",
  maxAttempts: 3,
  requesterKey: "ab".repeat(32),
  salt: `0x${"cd".repeat(32)}`,
});

describe("validateTerms", () => {
  it("accepts well-formed terms", () => expect(() => validateTerms(terms(), "0148")).not.toThrow());

  it("rejects mismatched ids, bad keys, bad amounts and bad targets", () => {
    expect(() => validateTerms(terms(), "0149")).toThrow(/does not match/);
    expect(() => validateTerms({ ...terms(), requesterKey: "abcd" }, "0148")).toThrow(/requesterKey/);
    expect(() => validateTerms({ ...terms(), bountyUsdg: "-5" }, "0148")).toThrow(/bountyUsdg/);
    expect(() => validateTerms({ ...terms(), maxAttempts: 0 }, "0148")).toThrow(/maxAttempts/);
    expect(() => validateTerms({ ...terms(), salt: "0x12" }, "0148")).toThrow(/salt/);
    expect(() => validateTerms({ ...terms(), target: { kind: "fork", address: "0x12", blockNumber: "1" } } as TaskTerms, "0148")).toThrow(/address/);
    // On a fork, "funds-leave" could pay for trading gains elsewhere: only conditions tied to the target.
    const fork = { kind: "fork", address: "0x00000000000000000000000000000000000000cc", blockNumber: "123" } as TaskTerms["target"];
    expect(() => validateTerms({ ...terms(), target: fork, condition: { template: "funds-leave", asset: { kind: "eth" } } }, "0148")).toThrow(/funds-leave cannot be used/);
    expect(() => validateTerms({ ...terms(), target: fork, condition: { template: "target-loses", measure: { kind: "eth" } } }, "0148")).not.toThrow();
    expect(() => validateTerms({ ...terms(), contest: false } as unknown as TaskTerms, "0148")).toThrow(/contest/);
  });

  it("accepts contest terms, and the contest flag changes the commitment", () => {
    expect(() => validateTerms({ ...terms(), contest: true }, "0148")).not.toThrow();
    expect(commitmentOfTerms({ ...terms(), contest: true })).not.toBe(commitmentOfTerms(terms()));
  });
});

describe("signed verdicts", () => {
  const verdict: Verdict = {
    taskId: "0148",
    attempt: 2,
    outcome: "condition-true",
    termsHash: `0x${"11".repeat(32)}`,
    exploitHash: `0x${"22".repeat(32)}`,
    commitment: `0x${"33".repeat(32)}`,
    mode: "SIMULATED",
    issuedAt: 1_790_000_000n,
  };

  it("verifies for the arbiter key and fails for any other key or any change", async () => {
    const arbiter = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const signature = await arbiter.signTypedData(verdictTypedData(verdict));
    expect(await verifyVerdict(verdict, signature, arbiter.address)).toBe(true);
    expect(await verifyVerdict(verdict, signature, other.address)).toBe(false);
    expect(await verifyVerdict({ ...verdict, outcome: "condition-false" }, signature, arbiter.address)).toBe(false);
    expect(await verifyVerdict({ ...verdict, mode: "TDX" }, signature, arbiter.address)).toBe(false);
    expect(await verifyVerdict({ ...verdict, commitment: `0x${"44".repeat(32)}` }, signature, arbiter.address)).toBe(false);
  });

  it("survives a JSON round trip", () => {
    expect(verdictFromJson(JSON.parse(JSON.stringify(verdictToJson(verdict))))).toEqual(verdict);
  });

  it("binds the worker when the verdict names one, and keeps old verdicts verifiable", async () => {
    const arbiter = privateKeyToAccount(generatePrivateKey());
    const worker = privateKeyToAccount(generatePrivateKey()).address;
    const someoneElse = privateKeyToAccount(generatePrivateKey()).address;
    const withWorker: Verdict = { ...verdict, worker };
    const signature = await arbiter.signTypedData(verdictTypedData(withWorker));
    expect(await verifyVerdict(withWorker, signature, arbiter.address)).toBe(true);
    expect(await verifyVerdict({ ...withWorker, worker: someoneElse }, signature, arbiter.address)).toBe(false);
    expect(await verifyVerdict(verdict, signature, arbiter.address)).toBe(false); // dropping the worker breaks it
    const oldSignature = await arbiter.signTypedData(verdictTypedData(verdict));
    expect(oldSignature).not.toBe(signature);
    expect(await verifyVerdict(verdict, oldSignature, arbiter.address)).toBe(true);
    expect(verdictFromJson(JSON.parse(JSON.stringify(verdictToJson(withWorker))))).toEqual(withWorker);
  });
});

describe("commitmentOfTerms", () => {
  it("equals termsCommitment of the terms without the salt, so the requester and the arbiter agree", () => {
    const t = terms();
    const { salt, ...rest } = t;
    expect(commitmentOfTerms(t)).toBe(termsCommitment(rest as unknown as Record<string, unknown>, salt));
    expect(commitmentOfTerms({ ...t, bountyUsdg: "49" })).not.toBe(commitmentOfTerms(t));
  });
});

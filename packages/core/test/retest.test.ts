import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  type FixSubmission, type Retest, type TaskTerms, type Verdict,
  commitmentOfTerms, fixCommitment, mlDsaKeyPairFromSeed, retestFromJson, retestToJson, retestTypedData,
  signRetestPq, signVerdictPq, validateFix, validateTerms, verifyRetest, verifyRetestPq, verifyVerdict, verifyVerdictPq,
} from "../src/index.ts";

const retest: Retest = {
  taskId: "t1",
  attempt: 2,
  number: 1,
  result: "stopped",
  termsHash: `0x${"11".repeat(32)}`,
  exploitHash: `0x${"22".repeat(32)}`,
  fixHash: `0x${"33".repeat(32)}`,
  fixCommitment: `0x${"44".repeat(32)}`,
  mode: "TDX",
  issuedAt: 1_790_000_000n,
};
const signer = privateKeyToAccount(`0x${"07".repeat(32)}`);
const pq = mlDsaKeyPairFromSeed(new Uint8Array(32).fill(5));

describe("retest signatures", () => {
  it("verify after a JSON round trip, and fail for every changed field", async () => {
    const signature = await signer.signTypedData(retestTypedData(retest));
    const pqSignature = signRetestPq(retest, pq.secretKey);
    const read = retestFromJson(JSON.parse(JSON.stringify(retestToJson(retest))));
    expect(await verifyRetest(read, signature, signer.address)).toBe(true);
    expect(verifyRetestPq(read, pqSignature, pq.publicKey)).toBe(true);
    const other = `0x${"99".repeat(32)}` as const;
    const changes: Partial<Retest>[] = [
      { taskId: "t2" }, { attempt: 3 }, { number: 2 }, { result: "still-works" }, { termsHash: other },
      { exploitHash: other }, { fixHash: other }, { fixCommitment: other }, { mode: "SIMULATED" }, { issuedAt: 1n },
    ];
    expect(changes).toHaveLength(Object.keys(retest).length);
    for (const change of changes) {
      expect(await verifyRetest({ ...retest, ...change }, signature, signer.address), JSON.stringify(Object.keys(change))).toBe(false);
      expect(verifyRetestPq({ ...retest, ...change }, pqSignature, pq.publicKey)).toBe(false);
    }
  });

  it("never pass for a verdict, nor a verdict for a retest", async () => {
    const verdict: Verdict = { taskId: "t1", attempt: 2, outcome: "condition-true", termsHash: retest.termsHash, exploitHash: retest.exploitHash, commitment: retest.fixCommitment, mode: "TDX", issuedAt: retest.issuedAt };
    expect(await verifyVerdict(verdict, await signer.signTypedData(retestTypedData(retest)), signer.address)).toBe(false);
    expect(verifyVerdictPq(verdict, signRetestPq(retest, pq.secretKey), pq.publicKey)).toBe(false);
    expect(verifyRetestPq(retest, signVerdictPq(verdict, pq.secretKey), pq.publicKey)).toBe(false);
  });
});

describe("fix submissions", () => {
  const salt = `0x${"ab".repeat(32)}` as const;
  it("commit to the source with a salt", () => {
    expect(fixCommitment("contract A {}", salt)).toBe(fixCommitment("contract A {}", salt));
    expect(fixCommitment("contract B {}", salt)).not.toBe(fixCommitment("contract A {}", salt));
    expect(fixCommitment("contract A {}", `0x${"cd".repeat(32)}`)).not.toBe(fixCommitment("contract A {}", salt));
  });

  it("are refused when malformed", () => {
    const good: FixSubmission = { v: 1, source: "contract A {}", salt };
    expect(() => validateFix(good)).not.toThrow();
    for (const bad of [null, {}, { ...good, v: 2 }, { ...good, source: "" }, { ...good, source: "x".repeat(200_001) }, { ...good, salt: "0x12" }]) {
      expect(() => validateFix(bad as FixSubmission)).toThrow(TypeError);
    }
  });
});

describe("terms.deliverExploit", () => {
  const terms: TaskTerms = {
    v: 1, taskId: "t1", target: { kind: "source", source: "contract A {}", scenarioEth: "1" }, condition: { template: "funds-leave", asset: { kind: "eth" } },
    bountyUsdg: "50", maxAttempts: 3, requesterKey: "ab".repeat(32), salt: `0x${"ab".repeat(32)}`,
  };
  it("is bound by the commitment and only fits exclusive tasks", () => {
    expect(() => validateTerms({ ...terms, deliverExploit: true }, "t1")).not.toThrow();
    expect(commitmentOfTerms({ ...terms, deliverExploit: true })).not.toBe(commitmentOfTerms(terms));
    expect(() => validateTerms({ ...terms, deliverExploit: true, contest: true }, "t1")).toThrow(/exclusive/);
    expect(() => validateTerms({ ...terms, deliverExploit: false } as unknown as TaskTerms, "t1")).toThrow(TypeError);
  });
});

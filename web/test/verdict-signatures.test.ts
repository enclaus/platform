import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { type Verdict, mlDsaKeyPairFromSeed, signVerdictPq, verdictTypedData } from "@enclaus/core";
import { checkVerdictSignatures } from "../lib/verdict-signatures";

const account = privateKeyToAccount(`0x${"42".repeat(32)}`);
const pq = mlDsaKeyPairFromSeed(new Uint8Array(32).fill(9));
const verdict: Verdict = {
  taskId: "t1",
  attempt: 1,
  outcome: "condition-true",
  termsHash: `0x${"11".repeat(32)}`,
  exploitHash: `0x${"22".repeat(32)}`,
  commitment: `0x${"33".repeat(32)}`,
  mode: "TDX",
  issuedAt: 1_790_000_000n,
  worker: "0x3333333333333333333333333333333333333333",
};

describe("checkVerdictSignatures", async () => {
  const signature = await account.signTypedData(verdictTypedData(verdict));
  const pqSignature = signVerdictPq(verdict, pq.secretKey);

  it("needs only EIP-712 from an arbiter without an ML-DSA key (before 0.6.0)", async () => {
    await expect(checkVerdictSignatures(verdict, signature, undefined, { signer: account.address })).resolves.toEqual({ pqSignature: null });
    await expect(checkVerdictSignatures(verdict, "0x00", undefined, { signer: account.address })).resolves.toBe(false);
  });

  it("needs both once the attestation carries an ML-DSA key", async () => {
    const arbiter = { signer: account.address, verdictPublicKeyPq: pq.publicKey };
    await expect(checkVerdictSignatures(verdict, signature, pqSignature, arbiter)).resolves.toEqual({ pqSignature });
    await expect(checkVerdictSignatures(verdict, signature, undefined, arbiter)).resolves.toBe(false);
    await expect(checkVerdictSignatures(verdict, signature, signVerdictPq({ ...verdict, attempt: 2 }, pq.secretKey), arbiter)).resolves.toBe(false);
    await expect(checkVerdictSignatures(verdict, undefined, pqSignature, arbiter)).resolves.toBe(false);
  });
});

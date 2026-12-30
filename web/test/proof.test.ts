// Public task proof: which tasks get a page, and that the signer is recovered from the real verdict
// of task 4e37c169 (paid 2026-12-01, signed by the TDX enclave signer).
import { describe, expect, it } from "vitest";
import type { TaskRow } from "../lib/db.ts";
import { mlDsaKeyPairFromSeed, signVerdictPq, verdictFromJson } from "@enclaus/core";
import { type AttemptRow, buildProof, proofEligible } from "../lib/proof.ts";

const task: TaskRow = {
  id: "4e37c1696f0a84a5",
  requester: "0x31980E39d8Eb56F2C6407d926D320e221d431880",
  kind: "exclusive",
  state: "paid",
  bounty_usdg: "1",
  max_attempts: 1,
  attempts_used: 1,
  commitment: "0x3286ef283e7d2ea4148a99deeee43240afbbdafacc9c41ffed984324b4dec9b4",
  public_summary: "MCP live run: replaceable owner (Enclaus pilot)",
  chain_id: 4663,
  deadline_hours: 72,
  agreement_id: "29",
  agreement_expires_at: 1796394577,
  agreement_contract: "0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed",
  worker: "0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A",
  worker_key: null,
  worker_key_v2: null,
  lock_tx: "0x56761eb82abe42fe562239b2dc61a08d29dace736c9a3c70c683109ae40ec629",
  winning_attempt: 1,
  release_tx: "0x1b9da5ddfd05a5eb29fa4efcc3b92c63b4a03b8ad3871fe1d31575c2a3e868e8",
  refund_tx: null,
  won_at: null,
  public_terms: null,
  holder_min: null,
  deliver_exploit: 0,
  created_at: 1796135353,
  updated_at: 1796135454,
};

const attempt: AttemptRow = {
  attempt: 1,
  worker: "0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A",
  outcome: "condition-true",
  verdict_json: JSON.stringify({
    taskId: "4e37c1696f0a84a5",
    attempt: 1,
    outcome: "condition-true",
    termsHash: "0x64b0e7b6c2e05e8fbff35ff7fda94b428718e341b82a2b77e4e5452d5db5c218",
    exploitHash: "0x215e3e32a8d5d444c0dddfe4bf0083a060eba707d8e1104bc88edb9439c530a9",
    commitment: "0x3286ef283e7d2ea4148a99deeee43240afbbdafacc9c41ffed984324b4dec9b4",
    mode: "TDX",
    issuedAt: "1796135453",
  }),
  signature: "0xe4425928ceacd8a4e36eca5aea271c0248cac3465c13444cd1c679e591eef7894a4db6dbcf6482776a5e52edc8a33cb183751a61140f50ac50f987bc4df2c5ad1b",
  created_at: 1796135453,
};

describe("task proof", () => {
  it("recovers the enclave signer from the real verdict and checks the commitment", async () => {
    const proof = await buildProof(task, attempt);
    expect(proof?.signer).toEqual({ address: "0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254", label: "Intel TDX enclave", enclave: true });
    expect(proof?.commitmentMatches).toBe(true);
    expect(proof?.escrow.agreementId).toBe("29");
  });

  it("gives no page to tasks of other requesters", async () => {
    const other = { ...task, requester: "0x1111111111111111111111111111111111111111" };
    expect(proofEligible(other)).toBe(false);
    expect(await buildProof(other, attempt)).toBeNull();
  });

  it("gives no page to unpaid tasks", () => {
    expect(proofEligible({ ...task, state: "checking" })).toBe(false);
  });

  it("does not credit a known signer when the verdict was changed", async () => {
    const changed = { ...attempt, verdict_json: attempt.verdict_json!.replace('"attempt":1', '"attempt":2') };
    const proof = await buildProof(task, changed);
    expect(proof?.signer.label).toBeNull();
    expect(proof?.signer.enclave).toBe(false);
  });

  it("shows no PQ signature for a verdict from before arbiter 0.6.0", async () => {
    expect((await buildProof(task, attempt))?.pq).toBeNull();
  });

  it("checks a PQ signature against the attested ML-DSA key", async () => {
    const keys = mlDsaKeyPairFromSeed(new Uint8Array(32).fill(3));
    const pqSignature = signVerdictPq(verdictFromJson(JSON.parse(attempt.verdict_json!)), keys.secretKey);
    const signed = { ...attempt, pq_signature: pqSignature };
    expect((await buildProof(task, signed, keys.publicKey))?.pq).toEqual({ signature: pqSignature, publicKey: keys.publicKey, valid: true });
    expect((await buildProof(task, signed, mlDsaKeyPairFromSeed(new Uint8Array(32).fill(4)).publicKey))?.pq?.valid).toBe(false);
    expect((await buildProof(task, signed))?.pq).toEqual({ signature: pqSignature, publicKey: null, valid: null });
  });

  it("flags a verdict whose commitment differs from the task's", async () => {
    const proof = await buildProof({ ...task, commitment: `0x${"ab".repeat(32)}` }, attempt);
    expect(proof?.commitmentMatches).toBe(false);
  });
});

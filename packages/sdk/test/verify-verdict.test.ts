// EnclausClient.verifyVerdict: both verdict signatures checked on this machine against the arbiter it
// verified itself. A v3 attestation (arbiter 0.6.0) binds the ML-DSA key; an older one has none.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Verdict, generateKeyPair, generateXWingKeyPair, mlDsaKeyPairFromSeed, reportDataOf, signVerdictPq, verdictToJson, verdictTypedData } from "@enclaus/core";
import { EnclausClient } from "../src/index.ts";

const BASE = "https://enclaus.test";
const PUBLISHED = "https://published.test/PUBLISHED.md";
const appCompose = '{"name":"enclaus-arbiter"}';
const composeHash = createHash("sha256").update(appCompose).digest("hex");
const sha384 = (...parts: Buffer[]) => createHash("sha384").update(Buffer.concat(parts)).digest();

function runtimeEvent(name: string, payloadHex: string) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(0x08000001);
  const digest = sha384(type, Buffer.from(":"), Buffer.from(name), Buffer.from(":"), Buffer.from(payloadHex, "hex"));
  return { imr: 3, event_type: 0x08000001, digest: digest.toString("hex"), event: name, event_payload: payloadHex };
}

async function arbiter(withPq: boolean) {
  const sealing = await generateKeyPair(true);
  const sealingV2 = await generateXWingKeyPair();
  const signer = privateKeyToAccount(generatePrivateKey());
  const pq = mlDsaKeyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)));
  const events = [runtimeEvent("app-id", "11".repeat(20)), runtimeEvent("compose-hash", composeHash)];
  let rtmr = Buffer.alloc(48);
  for (const event of events) rtmr = sha384(rtmr, Buffer.from(event.digest, "hex"));
  const reportData = new Uint8Array(64);
  reportData.set(Buffer.from(reportDataOf(sealing.publicKey, signer.address, sealingV2.publicKey, withPq ? pq.publicKey : null).slice(2), "hex"));
  const doc = { mode: "TDX", sealingPublicKey: sealing.publicKey, sealingPublicKeyV2: sealingV2.publicKey, signer: signer.address, ...(withPq ? { verdictPublicKeyPq: pq.publicKey } : {}), quote: "00", eventLog: JSON.stringify(events), appCompose, composeHash };
  const published = `| Date | Compose hash |\n|---|---|\n| 2026-12-26 | \`${composeHash}\` | current |\n`;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url === PUBLISHED) return new Response(published);
    if (url === `${BASE}/api/arbiter`) return new Response(JSON.stringify(doc), { headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  };
  const client = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl, verifyQuote: async () => ({ status: "UpToDate", reportData, rtMr3: new Uint8Array(rtmr) }), sealingSecret: new Uint8Array(32).fill(1) });
  return { client, signer, pq };
}

const verdict: Verdict = {
  taskId: "00000000000000a1",
  attempt: 1,
  outcome: "condition-true",
  termsHash: `0x${"11".repeat(32)}`,
  exploitHash: `0x${"22".repeat(32)}`,
  commitment: `0x${"33".repeat(32)}`,
  mode: "TDX",
  issuedAt: 1_798_300_000n, // after arbiter 0.6.0 (PQ_VERDICTS_SINCE)
  worker: "0x3333333333333333333333333333333333333333",
};

describe("verifyVerdict", () => {
  it("checks both signatures when the verified arbiter binds an ML-DSA key", async () => {
    const { client, signer, pq } = await arbiter(true);
    expect((await client.verifyArbiter()).verdictPublicKeyPq).toBe(pq.publicKey);
    const signature = await signer.signTypedData(verdictTypedData(verdict));
    const pqSignature = signVerdictPq(verdict, pq.secretKey);
    const json = verdictToJson(verdict);
    expect(await client.verifyVerdict({ verdict: json, signature, pqSignature })).toEqual({ classical: true, postQuantum: true, ok: true });
    expect(await client.verifyVerdict({ verdict: json, signature })).toEqual({ classical: true, postQuantum: false, ok: false });
    expect(await client.verifyVerdict({ verdict: { ...json, outcome: "condition-false" }, signature, pqSignature })).toEqual({ classical: false, postQuantum: false, ok: false });
  });

  it("reports postQuantum null for a verdict issued before PQ signatures existed, and false for a newer one without", async () => {
    const { client, signer } = await arbiter(true);
    const old = { ...verdict, issuedAt: 1_797_000_000n }; // 2026-12-11, arbiter 0.5.x
    const oldSignature = await signer.signTypedData(verdictTypedData(old));
    expect(await client.verifyVerdict({ verdict: verdictToJson(old), signature: oldSignature, pqSignature: null })).toEqual({ classical: true, postQuantum: null, ok: true });
    // Backdating a new verdict to hide a stripped PQ signature breaks the classical signature.
    expect(await client.verifyVerdict({ verdict: verdictToJson(old), signature: await signer.signTypedData(verdictTypedData(verdict)) })).toEqual({ classical: false, postQuantum: null, ok: false });
    const fresh = { ...verdict, issuedAt: 1_798_300_000n }; // after 0.6.0
    expect(await client.verifyVerdict({ verdict: verdictToJson(fresh), signature: await signer.signTypedData(verdictTypedData(fresh)) })).toEqual({ classical: true, postQuantum: false, ok: false });
  });

  it("reports postQuantum null for an arbiter without an ML-DSA key", async () => {
    const { client, signer } = await arbiter(false);
    expect((await client.verifyArbiter()).verdictPublicKeyPq).toBeNull();
    const signature = await signer.signTypedData(verdictTypedData(verdict));
    expect(await client.verifyVerdict({ verdict: verdictToJson(verdict), signature })).toEqual({ classical: true, postQuantum: null, ok: true });
  });
});

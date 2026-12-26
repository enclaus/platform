// Attestation checks on a synthetic dstack event log: the replay, the event digests, the key binding
// and the compose hash. The Intel signature check is injected (tested by its own library).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type ArbiterAttestationDoc, AttestationError, type QuoteCheck, reportDataOf, runtimeEventDigest, verifyArbiterAttestation } from "../src/attestation.ts";

const sha384 = (...parts: Buffer[]) => createHash("sha384").update(Buffer.concat(parts)).digest();
const appCompose = '{"name":"enclaus-arbiter","docker_compose_file":"services: {}"}';
const composeHash = createHash("sha256").update(appCompose).digest("hex");
const sealingPublicKey = "ab".repeat(32);
const signer = "0x29f0Ab17e59FC909289d68D7fb188c6D85B3f5b3";

/** A v1 runtime event as dstack writes it, with its real digest. */
function event(name: string, payloadHex: string) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(0x08000001);
  const digest = sha384(type, Buffer.from(":"), Buffer.from(name), Buffer.from(":"), Buffer.from(payloadHex, "hex"));
  return { imr: 3, event_type: 0x08000001, digest: digest.toString("hex"), event: name, event_payload: payloadHex };
}

function build(overrides: { events?: ReturnType<typeof event>[]; reportData?: string } = {}) {
  const events = overrides.events ?? [event("system-preparing", ""), event("app-id", "11".repeat(20)), event("compose-hash", composeHash), event("instance-id", "22".repeat(20))];
  let rtmr = Buffer.alloc(48);
  for (const e of events) rtmr = sha384(rtmr, Buffer.from(e.digest, "hex"));
  const reportData = Buffer.alloc(64);
  Buffer.from((overrides.reportData ?? reportDataOf(sealingPublicKey, signer)).slice(2), "hex").copy(reportData);
  const doc: ArbiterAttestationDoc = { mode: "TDX", sealingPublicKey, signer, quote: "00", eventLog: JSON.stringify([{ imr: 0, event_type: 1, digest: "ff", event: "", event_payload: "" }, ...events]), appCompose, composeHash };
  const check: QuoteCheck = { status: "UpToDate", reportData: new Uint8Array(reportData), rtMr3: new Uint8Array(rtmr) };
  return { doc, verifyQuote: async () => check, check };
}

describe("verifyArbiterAttestation", () => {
  it("binds a v2 (X-Wing) sealing key and refuses a stripped or swapped one", async () => {
    const v2 = "cd".repeat(1216);
    const bound = build({ reportData: reportDataOf(sealingPublicKey, signer, v2) });
    const withV2 = { ...bound.doc, sealingPublicKeyV2: v2 };
    await expect(verifyArbiterAttestation(withV2, { verifyQuote: bound.verifyQuote, publishedComposeHashes: [composeHash] })).resolves.toMatchObject({ sealingPublicKeyV2: v2 });
    // The same quote without the v2 key, or with another one, no longer matches.
    await expect(verifyArbiterAttestation(bound.doc, { verifyQuote: bound.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/does not bind/);
    await expect(verifyArbiterAttestation({ ...withV2, sealingPublicKeyV2: "ef".repeat(1216) }, { verifyQuote: bound.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/does not bind/);
    // A v1 quote cannot be passed off as carrying a v2 key.
    const v1 = build();
    await expect(verifyArbiterAttestation({ ...v1.doc, sealingPublicKeyV2: v2 }, { verifyQuote: v1.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/does not bind/);
  });

  it("binds the ML-DSA verdict key (v3) and refuses a stripped or swapped one", async () => {
    const v2 = "cd".repeat(1216);
    const pq = "9a".repeat(1952);
    const bound = build({ reportData: reportDataOf(sealingPublicKey, signer, v2, pq) });
    const withPq = { ...bound.doc, sealingPublicKeyV2: v2, verdictPublicKeyPq: pq };
    const options = { verifyQuote: bound.verifyQuote, publishedComposeHashes: [composeHash] };
    await expect(verifyArbiterAttestation(withPq, options)).resolves.toMatchObject({ sealingPublicKeyV2: v2, verdictPublicKeyPq: pq });
    await expect(verifyArbiterAttestation({ ...withPq, verdictPublicKeyPq: undefined }, options)).rejects.toThrow(/does not bind/);
    await expect(verifyArbiterAttestation({ ...withPq, verdictPublicKeyPq: "8b".repeat(1952) }, options)).rejects.toThrow(/does not bind/);
    // A v2 quote (arbiter 0.5.0) cannot be passed off as carrying an ML-DSA key, and reports none.
    const old = build({ reportData: reportDataOf(sealingPublicKey, signer, v2) });
    const oldOptions = { verifyQuote: old.verifyQuote, publishedComposeHashes: [composeHash] };
    await expect(verifyArbiterAttestation({ ...old.doc, sealingPublicKeyV2: v2, verdictPublicKeyPq: pq }, oldOptions)).rejects.toThrow(/does not bind/);
    await expect(verifyArbiterAttestation({ ...old.doc, sealingPublicKeyV2: v2 }, oldOptions)).resolves.toMatchObject({ verdictPublicKeyPq: null });
    expect(() => reportDataOf(sealingPublicKey, signer, null, pq)).toThrow(TypeError);
  });

  it("accepts a quote that binds the keys, replays, and runs a published build", async () => {
    const { doc, verifyQuote } = build();
    await expect(verifyArbiterAttestation(doc, { verifyQuote, publishedComposeHashes: [composeHash] })).resolves.toMatchObject({ composeHash, signer, tcbStatus: "UpToDate" });
  });

  it("refuses an unpublished build, other keys, an edited log, a bad TCB and simulated mode", async () => {
    const good = build();
    await expect(verifyArbiterAttestation(good.doc, { verifyQuote: good.verifyQuote, publishedComposeHashes: ["00".repeat(32)] })).rejects.toThrow(/not a published/);

    const otherKeys = build({ reportData: reportDataOf("cd".repeat(32), signer) });
    await expect(verifyArbiterAttestation(otherKeys.doc, { verifyQuote: otherKeys.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/does not bind/);

    // A log whose compose-hash payload was swapped but whose digest was kept.
    const edited = build();
    const log = JSON.parse(edited.doc.eventLog!);
    log[3].event_payload = "00".repeat(32);
    await expect(verifyArbiterAttestation({ ...edited.doc, eventLog: JSON.stringify(log) }, { verifyQuote: edited.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/does not match its digest/);

    // A log with an event dropped no longer replays to RTMR3.
    const dropped = build();
    const short = JSON.parse(dropped.doc.eventLog!).filter((e: { event: string }) => e.event !== "instance-id");
    await expect(verifyArbiterAttestation({ ...dropped.doc, eventLog: JSON.stringify(short) }, { verifyQuote: dropped.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/RTMR3/);

    const stale = build();
    await expect(verifyArbiterAttestation(stale.doc, { verifyQuote: async () => ({ ...stale.check, status: "OutOfDate" }), publishedComposeHashes: [composeHash] })).rejects.toThrow(/OutOfDate/);

    await expect(verifyArbiterAttestation({ ...good.doc, appCompose: `${appCompose} ` }, { verifyQuote: good.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toBeInstanceOf(AttestationError);
    await expect(verifyArbiterAttestation({ ...good.doc, mode: "SIMULATED" }, { verifyQuote: good.verifyQuote, publishedComposeHashes: [composeHash] })).rejects.toThrow(/not running in an enclave/);
  });

  it("computes v2 digests over dstack's canonical JSON", async () => {
    const json = `{"name":"compose-hash","payload":"deadbeef","type":134217729}`;
    const digest = await runtimeEventDigest({ event: "compose-hash", event_payload: "deadbeef", version: 2 });
    expect(Buffer.from(digest).toString("hex")).toBe(createHash("sha384").update(json).digest("hex"));
  });
});

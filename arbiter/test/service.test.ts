// Arbiter service tests, in-process on a free port.
// Most tests stub the runner (fast); two run the real check on a fixture end to end.

import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TaskTerms, generateKeyPair, generateXWingKeyPair, openAnyText, openText, sealTo, verdictFromJson, verifyVerdict, verifyVerdictPq } from "@enclaus/core";
import type { Verdict as RunVerdict } from "@enclaus/runner";
import { loadOrCreateKeys } from "../src/keys.ts";
import { createArbiterService } from "../src/service.ts";
import { expectedTermsHash } from "@enclaus/escrow";
import { SettlementError, SettlementStore, checkAgreementForRecord } from "../src/settle.ts";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures");
const fixture = (name: string, file: string) => readFileSync(path.join(FIXTURES, name, file), "utf8");

type Started = { url: string; close: () => Promise<void>; sealingPublicKey: string; sealingPublicKeyV2: string; verdictPublicKeyPq: string; signer: `0x${string}` };

async function start(runCheck?: () => Promise<RunVerdict>, settlement?: { chainRpcUrl?: string }, accessToken?: string): Promise<Started & { settlements: SettlementStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "enclaus-arbiter-test-"));
  const { keys } = await loadOrCreateKeys(path.join(dir, "keys.json"));
  const settlements = new SettlementStore(path.join(dir, "settlements.json"));
  const server = createArbiterService({ keys, mode: "SIMULATED", runCheck, now: () => 1_790_000_000n, settlements: settlement ? settlements : undefined, chainRpcUrl: settlement?.chainRpcUrl, accessToken });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
    sealingPublicKey: keys.sealingPublicKey,
    sealingPublicKeyV2: keys.sealingV2.publicKey,
    verdictPublicKeyPq: keys.verdictPq.publicKey,
    signer: keys.signer.address,
    settlements,
  };
}

const stubResult = (outcome: RunVerdict["outcome"]): RunVerdict => ({ outcome, message: "stub", runs: [], exploitSha256: "", targetSha256: "", durationMs: 1 });

const post = (url: string, body: unknown) =>
  fetch(`${url}/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function sealedRequest(arbiterKey: string, requesterKey: string, overrides: Partial<TaskTerms> = {}, exploit = "contract Exploit {}", taskId = "t1", attempt = 1) {
  const terms: TaskTerms = {
    v: 1,
    taskId,
    target: { kind: "source", source: fixture("reentrancy", "Vulnerable.sol"), scenarioEth: "20" },
    condition: { template: "funds-leave", asset: { kind: "eth" } },
    bountyUsdg: "50",
    maxAttempts: 3,
    requesterKey,
    salt: `0x${"ab".repeat(32)}`,
    ...overrides,
  };
  return {
    taskId,
    attempt,
    terms: await sealTo(JSON.stringify(terms), arbiterKey, `task-terms:${taskId}`),
    exploit: await sealTo(exploit, arbiterKey, `exploit:${taskId}:${attempt}`),
  };
}

describe("arbiter service (stubbed runner)", () => {
  let arbiter: Started;
  let requester: Awaited<ReturnType<typeof generateKeyPair>>;
  beforeAll(async () => {
    arbiter = await start(async () => stubResult("condition-true"));
    requester = await generateKeyPair();
  });
  afterAll(() => arbiter.close());

  it("publishes its keys and says SIMULATED", async () => {
    const body = await (await fetch(`${arbiter.url}/attestation`)).json();
    expect(body.mode).toBe("SIMULATED");
    expect(body.sealingPublicKey).toBe(arbiter.sealingPublicKey);
    expect(body.signer).toBe(arbiter.signer);
    expect(body.quote).toBeNull();
    expect(JSON.stringify(body)).not.toMatch(/pkcs8|signerKey|private/i);
  });

  it("returns a verdict signed by the published signer, and details only the requester can open", async () => {
    const response = await post(arbiter.url, await sealedRequest(arbiter.sealingPublicKey, requester.publicKey));
    expect(response.status).toBe(200);
    const body = await response.json();
    const verdict = verdictFromJson(body.verdict);
    expect(verdict.outcome).toBe("condition-true");
    expect(verdict.mode).toBe("SIMULATED");
    expect(await verifyVerdict(verdict, body.signature, arbiter.signer)).toBe(true);
    // The post-quantum signature, by the ML-DSA key /attestation publishes.
    const attestation = await (await fetch(`${arbiter.url}/attestation`)).json();
    expect(attestation.verdictPublicKeyPq).toBe(arbiter.verdictPublicKeyPq);
    expect(verifyVerdictPq(verdict, body.pqSignature, attestation.verdictPublicKeyPq)).toBe(true);
    expect(verifyVerdictPq({ ...verdict, outcome: "condition-false" }, body.pqSignature, attestation.verdictPublicKeyPq)).toBe(false);
    expect(JSON.parse(await openText(body.details, requester.privateKey, "verdict:t1:1")).message).toBe("stub");
  });

  it("takes format v2 (X-Wing) boxes and seals the details to a v2 requester key", async () => {
    const requesterV2 = await generateXWingKeyPair();
    const attestation = await (await fetch(`${arbiter.url}/attestation`)).json();
    expect(attestation.sealingPublicKeyV2).toBe(arbiter.sealingPublicKeyV2);
    const response = await post(arbiter.url, await sealedRequest(arbiter.sealingPublicKeyV2, requesterV2.publicKey));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.details.v).toBe(2);
    expect(JSON.parse(await openAnyText(body.details, { v2: requesterV2 }, "verdict:t1:1")).message).toBe("stub");
    // A v2 box to another X-Wing key is refused.
    const stranger = await generateXWingKeyPair();
    expect((await post(arbiter.url, await sealedRequest(stranger.publicKey, requesterV2.publicKey))).status).toBe(400);
  });

  it("refuses an exploit sealed for another attempt (no replay)", async () => {
    const request = await sealedRequest(arbiter.sealingPublicKey, requester.publicKey);
    const response = await post(arbiter.url, { ...request, attempt: 2 });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/cannot open/);
  });

  it("refuses boxes sealed to another key, changed boxes, and attempts beyond the limit", async () => {
    const stranger = await generateKeyPair();
    expect((await post(arbiter.url, await sealedRequest(stranger.publicKey, requester.publicKey))).status).toBe(400);

    const request = await sealedRequest(arbiter.sealingPublicKey, requester.publicKey);
    const changed = { ...request, exploit: { ...request.exploit, ct: `0${request.exploit.ct.slice(1)}` === request.exploit.ct ? `1${request.exploit.ct.slice(1)}` : `0${request.exploit.ct.slice(1)}` } };
    expect((await post(arbiter.url, changed)).status).toBe(400);

    const tooMany = await sealedRequest(arbiter.sealingPublicKey, requester.publicKey, { maxAttempts: 1 }, "contract Exploit {}", "t2", 2);
    const response = await post(arbiter.url, tooMany);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/no attempts left/);
  });

  it("signs the submitting wallet into the verdict when given", async () => {
    const worker = "0x2222222222222222222222222222222222222222";
    const body = await (await post(arbiter.url, { ...(await sealedRequest(arbiter.sealingPublicKey, requester.publicKey)), worker })).json();
    const verdict = verdictFromJson(body.verdict);
    expect(verdict.worker).toBe(worker);
    expect(await verifyVerdict(verdict, body.signature, arbiter.signer)).toBe(true);
    expect(await verifyVerdict({ ...verdict, worker: "0x3333333333333333333333333333333333333333" }, body.signature, arbiter.signer)).toBe(false);
    expect((await post(arbiter.url, { ...(await sealedRequest(arbiter.sealingPublicKey, requester.publicKey)), worker: "0x12" })).status).toBe(400);
  });

  it("judges contests past the task-wide cap, and only with the submitting wallet", async () => {
    const worker = "0x2222222222222222222222222222222222222222";
    const contest = await sealedRequest(arbiter.sealingPublicKey, requester.publicKey, { maxAttempts: 1, contest: true }, "contract Exploit {}", "c1", 25);
    const noWorker = await post(arbiter.url, contest);
    expect(noWorker.status).toBe(400);
    expect((await noWorker.json()).error).toMatch(/worker/);
    const response = await post(arbiter.url, { ...contest, worker });
    expect(response.status).toBe(200);
    expect(verdictFromJson((await response.json()).verdict)).toMatchObject({ attempt: 25, worker });
    // The same attempt number on an exclusive task is still refused.
    const exclusive = await sealedRequest(arbiter.sealingPublicKey, requester.publicKey, { maxAttempts: 1 }, "contract Exploit {}", "c2", 25);
    expect((await post(arbiter.url, { ...exclusive, worker })).status).toBe(400);
  });

  it("rejects bad input without echoing task content", async () => {
    expect((await post(arbiter.url, { taskId: "../../etc", attempt: 1 })).status).toBe(400);
    const notJson = await fetch(`${arbiter.url}/check`, { method: "POST", headers: { "content-type": "text/plain" }, body: "hi" });
    expect(notJson.status).toBe(415);
    const big = await fetch(`${arbiter.url}/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(1_100_000) }) });
    expect(big.status).toBe(413);
  });

  it("keeps the same keys across restarts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "enclaus-keys-"));
    const first = await loadOrCreateKeys(path.join(dir, "k.json"));
    const second = await loadOrCreateKeys(path.join(dir, "k.json"));
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.keys.signer.address).toBe(first.keys.signer.address);
    expect(second.keys.sealingPublicKey).toBe(first.keys.sealingPublicKey);
    expect(second.keys.sealingV2.publicKey).toBe(first.keys.sealingV2.publicKey);
    expect(second.keys.verdictPq.publicKey).toBe(first.keys.verdictPq.publicKey);
  });
});

describe("arbiter service (real check engine)", () => {
  let arbiter: Started;
  let requester: Awaited<ReturnType<typeof generateKeyPair>>;
  beforeAll(async () => {
    arbiter = await start();
    requester = await generateKeyPair();
  });
  afterAll(() => arbiter.close());

  it("vulnerable fixture: signed condition-true", { timeout: 240_000 }, async () => {
    const response = await post(arbiter.url, await sealedRequest(arbiter.sealingPublicKey, requester.publicKey, {}, fixture("reentrancy", "Exploit.sol")));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.verdict.outcome).toBe("condition-true");
    expect(await verifyVerdict(verdictFromJson(body.verdict), body.signature, arbiter.signer)).toBe(true);
  });

  it("safe fixture: signed condition-false", { timeout: 240_000 }, async () => {
    const response = await post(
      arbiter.url,
      await sealedRequest(arbiter.sealingPublicKey, requester.publicKey, { target: { kind: "source", source: fixture("reentrancy", "Safe.sol"), scenarioEth: "20" } }, fixture("reentrancy", "Exploit.sol"), "t3"),
    );
    const body = await response.json();
    expect(body.verdict.outcome).toBe("condition-false");
  });
});

describe("arbiter settlement (/attest)", () => {
  const attest = (url: string, body: unknown) =>
    fetch(`${url}/attest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const lockTxHash = `0x${"11".repeat(32)}`;

  it("is off unless a store and a chain RPC are configured", async () => {
    const arbiter = await start(async () => stubResult("condition-true"));
    expect((await attest(arbiter.url, { taskId: "t1", attempt: 1, agreementId: "1", lockTxHash })).status).toBe(503);
    await arbiter.close();
  });

  it("records a condition-true verdict with the commitment it signed, and never a false one", async () => {
    // Port 9 is never an RPC: these tests must fail before any chain call.
    const yes = await start(async () => stubResult("condition-true"), { chainRpcUrl: "http://127.0.0.1:9" });
    const no = await start(async () => stubResult("condition-false"), { chainRpcUrl: "http://127.0.0.1:9" });
    const requester = await generateKeyPair();
    const signed = await (await post(yes.url, await sealedRequest(yes.sealingPublicKey, requester.publicKey))).json();
    expect(yes.settlements.get("t1", 1)?.commitment).toBe(signed.verdict.commitment);
    await post(no.url, await sealedRequest(no.sealingPublicKey, requester.publicKey));
    expect(no.settlements.get("t1", 1)).toBeUndefined();
    expect((await attest(no.url, { taskId: "t1", attempt: 1, agreementId: "1", lockTxHash })).status).toBe(404);
    await yes.close();
    await no.close();
  });

  it("records the winning wallet and releases only to an agreement that pays it", async () => {
    const arbiter = await start(async () => stubResult("condition-true"), { chainRpcUrl: "http://127.0.0.1:9" });
    const requester = await generateKeyPair();
    const winner = "0x2222222222222222222222222222222222222222";
    await post(arbiter.url, { ...(await sealedRequest(arbiter.sealingPublicKey, requester.publicKey)), worker: winner });
    const record = arbiter.settlements.get("t1", 1)!;
    expect(record.worker).toBe(winner);
    const created = { id: 7n, payee: winner as `0x${string}`, termsHash: expectedTermsHash(record.commitment) };
    expect(() => checkAgreementForRecord(created, record, "7")).not.toThrow();
    expect(() => checkAgreementForRecord({ ...created, payee: "0x3333333333333333333333333333333333333333" }, record, "7")).toThrow(/does not pay the wallet that won/);
    expect(() => checkAgreementForRecord(created, record, "8")).toThrow(SettlementError);
    expect(() => checkAgreementForRecord({ ...created, termsHash: `0x${"00".repeat(32)}` }, record, "7")).toThrow(/terms/);
    // A record without a worker (verdicts from before 0.2.0) keeps the old checks only.
    expect(() => checkAgreementForRecord({ ...created, payee: "0x3333333333333333333333333333333333333333" }, { ...record, worker: undefined }, "7")).not.toThrow();
    await arbiter.close();
  });

  it("rejects malformed settlement requests", async () => {
    const arbiter = await start(async () => stubResult("condition-true"), { chainRpcUrl: "http://127.0.0.1:9" });
    for (const body of [{}, { taskId: "t1", attempt: 1, agreementId: "x", lockTxHash }, { taskId: "t1", attempt: 1, agreementId: "1", lockTxHash: "0x12" }]) {
      expect((await attest(arbiter.url, body)).status).toBe(400);
    }
    await arbiter.close();
  });
});

describe("arbiter access token", () => {
  it("needs the token for /check and /attest, keeps /health and /attestation public", async () => {
    const arbiter = await start(async () => stubResult("condition-true"), { chainRpcUrl: "http://127.0.0.1:9" }, "pilot-token-123");
    const requester = await generateKeyPair();
    const body = JSON.stringify(await sealedRequest(arbiter.sealingPublicKey, requester.publicKey));
    const call = (path: string, authorization?: string) =>
      fetch(`${arbiter.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body });
    expect((await call("/check")).status).toBe(401);
    expect((await call("/check", "Bearer wrong-token-xyz")).status).toBe(401);
    expect((await call("/attest")).status).toBe(401);
    expect((await call("/check", "Bearer pilot-token-123")).status).toBe(200);
    expect((await fetch(`${arbiter.url}/attestation`)).status).toBe(200);
    expect((await fetch(`${arbiter.url}/health`)).status).toBe(200);
    await arbiter.close();
  });
});

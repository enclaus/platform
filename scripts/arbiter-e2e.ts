// End-to-end check of a running arbiter (local process or Docker container), acting as a requester:
// fetch the attestation, seal every fixture task and exploit to the arbiter's key, POST /check,
// verify the verdict signature against the published signer, and open the sealed details.
//
//   node scripts/arbiter-e2e.ts http://127.0.0.1:8080
//   Seals as format v2 (X-Wing) when the arbiter publishes a v2 key; SEAL_FORMAT=v1 forces the old format.
//
// Exits non-zero if any fixture gets the wrong verdict or a bad signature.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Condition, type TaskTerms, generateKeyPair, generateXWingKeyPair, openAnyText, randomSalt, sealTo, verdictFromJson, verifyVerdict, verifyVerdictPq } from "../packages/core/src/index.ts";

const base = process.argv[2] ?? "http://127.0.0.1:8080";
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");
const CASES = ["reentrancy", "unprotected-init", "missing-access", "bonus-drain", "old-underflow"];
const read = (name: string, file: string) => readFileSync(path.join(FIXTURES, name, file), "utf8");

const attestation = await (await fetch(`${base}/attestation`)).json();
console.log(`arbiter ${attestation.version} mode=${attestation.mode} signer=${attestation.signer}`);
const v2 = Boolean(attestation.sealingPublicKeyV2) && process.env.SEAL_FORMAT !== "v1";
const requester = { v1: await generateKeyPair(), v2: await generateXWingKeyPair() };
const arbiterKey: string = v2 ? attestation.sealingPublicKeyV2 : attestation.sealingPublicKey;
const requesterKey = v2 ? requester.v2.publicKey : requester.v1.publicKey;
console.log(`sealing format ${v2 ? "v2 (X-Wing)" : "v1 (X25519)"}`);

let failures = 0;
let n = 0;
for (const name of CASES) {
  const { condition, scenarioEth } = JSON.parse(read(name, "case.json")) as { condition: Condition; scenarioEth: string };
  for (const variant of ["Vulnerable", "Safe"] as const) {
    n++;
    const taskId = `e2e-${n}`;
    const terms: TaskTerms = {
      v: 1,
      taskId,
      target: { kind: "source", source: read(name, `${variant}.sol`), scenarioEth },
      condition,
      bountyUsdg: "50",
      maxAttempts: 3,
      requesterKey,
      salt: randomSalt(),
    };
    const started = Date.now();
    const response = await fetch(`${base}/check`, {
      method: "POST",
      // ARBITER_TOKEN: needed when the arbiter runs with an access token (the deployed one does).
      headers: { "content-type": "application/json", ...(process.env.ARBITER_TOKEN ? { authorization: `Bearer ${process.env.ARBITER_TOKEN}` } : {}) },
      body: JSON.stringify({
        taskId,
        attempt: 1,
        terms: await sealTo(JSON.stringify(terms), arbiterKey, `task-terms:${taskId}`),
        exploit: await sealTo(read(name, "Exploit.sol"), arbiterKey, `exploit:${taskId}:1`),
      }),
    });
    const body = await response.json();
    const expected = variant === "Vulnerable" ? "condition-true" : "condition-false";
    // Arbiter 0.6.0+: the ML-DSA-65 signature must verify against the key /attestation publishes.
    const pqKey: string | undefined = attestation.verdictPublicKeyPq;
    const pqOk = !pqKey || (response.ok && verifyVerdictPq(verdictFromJson(body.verdict), body.pqSignature, pqKey));
    const signed = response.ok && pqOk && (await verifyVerdict(verdictFromJson(body.verdict), body.signature, attestation.signer));
    const details = response.ok ? JSON.parse(await openAnyText(body.details, requester, `verdict:${taskId}:1`)) : undefined;
    const ok = response.ok && body.verdict.outcome === expected && signed && body.verdict.mode === attestation.mode && details?.runs?.length === 2;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${name.padEnd(17)} ${variant.padEnd(10)} -> ${response.ok ? body.verdict.outcome : `HTTP ${response.status} ${body.error}`}` +
        `  signature ${signed ? "valid" : "INVALID"}${pqKey ? (pqOk ? " +pq" : " PQ-INVALID") : ""}  ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  }
}
console.log(failures === 0 ? `all ${n} fixtures correct` : `${failures} of ${n} failed`);
process.exit(failures === 0 ? 0 : 1);

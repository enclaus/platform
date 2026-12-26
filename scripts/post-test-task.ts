// Posts one sealed task as a throwaway requester wallet, for trying worker agents locally.
//   node scripts/post-test-task.ts [http://localhost:4881] [fixture-folder]
// Sealed exactly as the browser does: format v2 (X-Wing), terms to the arbiter and to the requester's own v3 key
// (signature + a local secret; a throwaway one here, so the requester's copy cannot be opened later).
import { readFileSync } from "node:fs";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type TaskTerms, commitmentOfTerms, randomSalt, newSealingSecret, sealingKeyMessage, sealingKeyV3FromSignature, sealTo, signInMessage } from "../packages/core/src/index.ts";

const base = process.argv[2] ?? "http://localhost:4881";
const folder = process.argv[3] ?? "fixtures-heldout/open-mint";
const requester = privateKeyToAccount(generatePrivateKey());

const nonceResponse = await fetch(`${base}/api/auth/nonce`);
const nonceCookie = nonceResponse.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_nonce="))!;
const { nonce } = await nonceResponse.json();
const message = signInMessage({ address: requester.address, domain: new URL(base).host, uri: `${base}/app`, nonce, issuedAt: new Date() });
const verified = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature: await requester.signMessage({ message }) }) });
const cookie = verified.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_session="))!;

const key = await sealingKeyV3FromSignature(await requester.signMessage({ message: sealingKeyMessage(requester.address) }), newSealingSecret());
const arbiter = await (await fetch(`${base}/api/arbiter`)).json();
const { condition, scenarioEth } = JSON.parse(readFileSync(path.join(folder, "case.json"), "utf8"));
const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
const terms: TaskTerms = { v: 1, taskId: id, target: { kind: "source", source: readFileSync(path.join(folder, "Vulnerable.sol"), "utf8"), scenarioEth }, condition, bountyUsdg: "5", maxAttempts: 2, requesterKey: key.publicKey, salt: randomSalt() };
const text = JSON.stringify(terms);
const response = await fetch(`${base}/api/tasks`, {
  method: "POST",
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify({ id, commitment: commitmentOfTerms(terms), bountyUsdg: "5", maxAttempts: 2, deadlineHours: 72, summary: `Test task: ${path.basename(folder)}`, requesterKey: key.publicKey, terms: { arbiter: await sealTo(text, arbiter.sealingPublicKeyV2, `task-terms:${id}`), requester: await sealTo(text, key.publicKey, `task-terms:${id}`) } }),
});
console.log(response.status, id, (await response.json()).task?.state);

// Phase 0 check for Kestrel's AI step (docs/plan-kestrel-ai-step.md): can the scan server (Node, not a
// browser) verify Locksley's E2EE v3 attestation and encrypt a request with OffRouter's pinned client
// files? $0: public GET requests only (model list, attestation, Intel collateral). Nothing is sent to
// the model, no key is used.
//   node scripts/offrouter-v3-node-check.mjs

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://offrouter.org/v1";
const MODEL = "locksley-27b";
const pins = JSON.parse(readFileSync(path.join(ROOT, "web/lib/offrouter-pins.json"), "utf8"));

/** Imports exactly the bytes whose hash matches the pin (the bundles have no imports of their own). */
async function loadPinned(file) {
  const bytes = readFileSync(path.join(ROOT, "web/public/vendor/offrouter", file));
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== pins[file]) throw new Error(`${file} does not match the pinned hash`);
  return import(`data:text/javascript;base64,${bytes.toString("base64")}`);
}

const getJson = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${new URL(url).pathname}`);
  return response.json();
};

const step = (ok, text) => console.log(`${ok ? "ok  " : "FAIL"}  ${text}`);

const verifier = await loadPinned("verify.js");
const e2ee = await loadPinned("e2ee.js");
step(true, "pinned e2ee.js and verify.js load in Node");

const catalog = await getJson(`${API}/models`);
const entry = (catalog.data ?? catalog).find((m) => m.id === MODEL);
step(entry?.e2ee?.version === "3", `${MODEL} listed with E2EE v${entry?.e2ee?.version}, $${entry?.input_usdc_per_mtok} in / $${entry?.output_usdc_per_mtok} out per M tokens, context ${entry?.context_length}`);

const nonce = randomBytes(32).toString("hex");
const report = await getJson(`${API}/private/attestation?model=${MODEL}&nonce=${nonce}`);
const started = Date.now();
const checked = await verifier.attestedHybridKey(report, nonce);
if (!checked.ok) {
  step(false, `attestation did not verify: ${checked.why}`);
  process.exit(1);
}
const keyBytes = Buffer.from(checked.key.public_key, "hex");
const keyIdOk = keyBytes.length === 1216 && createHash("sha256").update(keyBytes).digest("hex") === checked.key.key_id.toLowerCase();
step(checked.key.model === entry.e2ee.model, `attestation verified in ${Date.now() - started} ms (signer ${checked.signer}, model ${checked.key.model})`);
step(keyIdOk, "key_id is the sha256 of a 1216-byte X-Wing key");

const secret = "contract Probe { /* plaintext marker 7f3a */ }";
const session = await e2ee.encryptRequest(
  { model: MODEL, messages: [{ role: "user", content: secret }], max_tokens: 16, stream: true },
  { key: { algo: checked.key.algo, public_key: checked.key.public_key, key_id: checked.key.key_id }, model: checked.key.model },
);
const headerNames = Object.keys(session.headers).map((h) => h.toLowerCase());
const needed = ["x-e2ee-version", "x-model-pub-key", "x-e2ee-encap", "x-e2ee-nonce", "x-e2ee-timestamp"];
step(needed.every((h) => headerNames.includes(h)) && session.headers["X-E2EE-Version"] === "3", `request headers: ${headerNames.join(", ")}`);
step(!JSON.stringify(session.body).includes("plaintext marker"), "message content is encrypted in the body (marker not readable)");
console.log("\nNot sent: a real call needs a prepaid key and the owner's yes (phase 1).");

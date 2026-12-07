// Development only: downloads OffRouter's e2ee.js and verify.js into the git-ignored folder
// web/public/vendor/offrouter/ and checks them against web/lib/offrouter-pins.json.
// The files have no visible license, so they are never committed (see docs/offrouter-e2ee-v3.md).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const pins = JSON.parse(readFileSync(new URL("../web/lib/offrouter-pins.json", import.meta.url), "utf8"));
const target = new URL("../web/public/vendor/offrouter/", import.meta.url);
mkdirSync(target, { recursive: true });

const sources = { "e2ee.js": "https://offrouter.org/assets/e2ee/e2ee.js", "verify.js": "https://offrouter.org/assets/verify/verify.js" };
let failed = false;
for (const [name, url] of Object.entries(sources)) {
  const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex");
  const match = hash === pins[name];
  console.log(`${name}: ${bytes.length} bytes, sha256 ${hash} ${match ? "matches the pin" : "DIFFERS from the pin (not written)"}`);
  if (match) writeFileSync(new URL(name, target), bytes);
  else failed = true;
}
process.exit(failed ? 1 : 0);

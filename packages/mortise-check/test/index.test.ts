// The package's checks: unique targets, the request each sends, and every answer of the scan service mapped to
// a verdict. The service is a third party outside Mortise, so it is served here by a local HTTP server that answers
// the way it does; a live run is opt-in (TARGET_CHECK_LIVE=1) because its free quota is a few checks per IP a day.
// Nothing here touches a contract or the chain.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { after, before, test } from "node:test";
import { getAddress } from "viem";
import { TARGET_CHECK_CLIENT, TARGET_CHECK_LIMITS, callTargets, checkCallTargets, targetVerdict } from "../src/index.ts";

const A = getAddress("0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e");
const B = getAddress("0x00000000000000000000000000000000000000b0");
const C = getAddress("0x00000000000000000000000000000000000000c0");

// The service's answers per address, as it sends them.
const answers: Record<string, { status: number; body: unknown }> = {
  [A.toLowerCase()]: { status: 200, body: { found: true, summary: "An attacker became the owner.", functionsUsed: ["Vault.setOwner(address)"], tried: 7, contractName: "Vault" } },
  [B.toLowerCase()]: { status: 200, body: { found: false, summary: "No working exploit in 12 tries.", tried: 12, contractName: "Keeper" } },
  [C.toLowerCase()]: { status: 422, body: { error: "This address has no verified source.", kind: "not-verified" } },
};
const seen: { path: string; headers: IncomingHttpHeaders }[] = [];
const server = createServer((req, res) => {
  seen.push({ path: req.url ?? "", headers: req.headers });
  const address = (req.url ?? "").split("/").pop()?.toLowerCase() ?? "";
  const answer = answers[address] ?? { status: 503, body: { error: "busy: try again in a minute" } };
  res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
});
let url = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test("callTargets keeps each target once, checksummed, in first-seen order", () => {
  const specs = [
    { target: A },
    { target: B },
    { target: A.toLowerCase() },
  ];
  assert.deepEqual(callTargets(specs), [A, B]);
  assert.throws(() => callTargets([{ target: "0x1234" }]), /not an address/);
});

test("each unique target is checked once, tagged, with the partner key only when one is given", async () => {
  seen.length = 0;
  const specs = [{ target: A }, { target: B }, { target: A }];
  const { checks, limits } = await checkCallTargets(specs, { scanUrl: `${url}/` });
  assert.deepEqual(seen.map((s) => s.path), [`/v1/scan-address/${A}`, `/v1/scan-address/${B}`]);
  assert.equal(seen[0]!.headers["x-enclaus-client"], TARGET_CHECK_CLIENT);
  assert.equal(seen[0]!.headers["x-partner-key"], undefined);
  assert.equal(limits, TARGET_CHECK_LIMITS);
  assert.equal(checks.length, 2);

  seen.length = 0;
  await checkCallTargets([{ target: B }], { scanUrl: url, partnerKey: " pk-1 " });
  assert.equal(seen[0]!.headers["x-partner-key"], "pk-1");
});

test("answers map to verdicts that never claim a contract is sound, and never carry exploit code", async () => {
  const { checks } = await checkCallTargets([{ target: A }, { target: B }, { target: C }, { target: getAddress("0x00000000000000000000000000000000000000d0") }], { scanUrl: url });
  assert.deepEqual(
    checks.map((c) => [c.verdict, c.kind ?? null]),
    [["exploit-found", null], ["none-found", null], ["could-not-check", "not-verified"], ["could-not-check", "busy"]],
  );
  assert.ok(checks.every((c) => c.notProofSafe === true));
  assert.equal(checks[0]!.contract, "Vault");
  assert.equal(checks[0]!.tried, 7);
  assert.ok(!JSON.stringify(checks).includes("contract Exploit"));
  assert.deepEqual(targetVerdict(A, 401, {}), { target: A, verdict: "could-not-check", notProofSafe: true, kind: "unknown-partner-key", reason: "the service answered 401" });
  assert.equal(targetVerdict(A, 500, {}).kind, "http-500");
  // Nothing scanned and a run past the service's deadline are errors with their own kind, never a none-found.
  assert.deepEqual(targetVerdict(A, 422, { error: "No result: Kestrel could not set Vault up", kind: "setup-reverted" }), { target: A, verdict: "could-not-check", notProofSafe: true, kind: "setup-reverted", reason: "No result: Kestrel could not set Vault up" });
  assert.deepEqual(targetVerdict(A, 504, { error: "time limit reached, nothing charged", kind: "timeout" }), { target: A, verdict: "could-not-check", notProofSafe: true, kind: "timeout", reason: "time limit reached, nothing charged" });
});

test("a service that cannot be reached gives could-not-check for each target, never a throw", async () => {
  const { checks } = await checkCallTargets([{ target: A }, { target: B }], { scanUrl: "http://127.0.0.1:1", timeoutMs: 2_000 });
  assert.deepEqual(checks.map((c) => [c.target, c.verdict, c.kind]), [[A, "could-not-check", "unreachable"], [B, "could-not-check", "unreachable"]]);
});

test("the limits say what a verdict is not", () => {
  const text = TARGET_CHECK_LIMITS.join(" ");
  assert.match(text, /third-party/);
  assert.match(text, /does not show the contract cannot be broken/);
  assert.doesNotMatch(text.toLowerCase(), /\bsafe\b|\baudit/);
});

test("live: one check against the real service (TARGET_CHECK_LIVE=1)", { skip: process.env.TARGET_CHECK_LIVE !== "1" }, async () => {
  const { checks } = await checkCallTargets([{ target: A }]);
  assert.equal(checks.length, 1);
  assert.ok(["exploit-found", "none-found", "could-not-check"].includes(checks[0]!.verdict));
  assert.equal(checks[0]!.notProofSafe, true);
});

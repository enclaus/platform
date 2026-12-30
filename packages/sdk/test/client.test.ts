// EnclausClient against an in-memory stand-in for enclaus.dev: the arbiter must verify locally
// before anything is sealed to it, a posted task can be opened again by its requester, and a lock
// plan is refused when the escrow transactions do not match the task.
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { type Hex, encodeFunctionData, erc20Abi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type AnySealedBox, type FixSubmission, type QuoteCheck, type Retest, type XWingKeyPair, boxHashAny, fixCommitment, generateKeyPair, generateXWingKeyPair, openAnyText, reportDataOf, retestToJson, retestTypedData, sealTo, sealingKeyMessage, sealingKeyV2FromSignature, sealingKeyV3FromSignature } from "@enclaus/core";
import { AGREEMENT_ABI, BULL, USDG, expectedTermsHash } from "@enclaus/escrow";
import { EnclausClient, EnclausError, SEALING_SECRET_MISSING, parsePublishedBuilds } from "../src/index.ts";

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

interface Fake {
  arbiterKey: Awaited<ReturnType<typeof generateKeyPair>>;
  arbiterKeyV2: XWingKeyPair;
  signer: ReturnType<typeof privateKeyToAccount>;
  quoteCheck: QuoteCheck;
  published: string;
  tasks: Map<string, { task: Record<string, unknown>; boxes: AnySealedBox[]; commitment: Hex; publicTerms?: Record<string, unknown> }>;
  tamperPayee: boolean;
  calls: { route: string; body: Record<string, unknown> }[];
}
let fake: Fake;

async function setup() {
  const arbiterKey = await generateKeyPair(true);
  const arbiterKeyV2 = await generateXWingKeyPair();
  const signer = privateKeyToAccount(generatePrivateKey());
  const events = [runtimeEvent("app-id", "11".repeat(20)), runtimeEvent("compose-hash", composeHash)];
  let rtmr = Buffer.alloc(48);
  for (const e of events) rtmr = sha384(rtmr, Buffer.from(e.digest, "hex"));
  const reportData = new Uint8Array(64);
  reportData.set(Buffer.from(reportDataOf(arbiterKey.publicKey, signer.address, arbiterKeyV2.publicKey).slice(2), "hex"));
  fake = {
    arbiterKey,
    arbiterKeyV2,
    signer,
    quoteCheck: { status: "UpToDate", reportData, rtMr3: new Uint8Array(rtmr) },
    published: `| Date | Compose hash |\n|---|---|\n| 2026-12-01 | \`${composeHash}\` | current |\n| 2026-11-30 (retired) | \`${"00".repeat(32)}\` | old |\n`,
    tasks: new Map(),
    tamperPayee: false,
    calls: [],
  };
  (fake as Fake & { doc: unknown }).doc = { mode: "TDX", sealingPublicKey: arbiterKey.publicKey, sealingPublicKeyV2: arbiterKeyV2.publicKey, signer: signer.address, quote: "00", eventLog: JSON.stringify(events), appCompose, composeHash };
}

const worker = "0x2222222222222222222222222222222222222222";

/** A tiny stand-in for the app's API. */
const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  if (url === PUBLISHED) return new Response(fake.published);
  const path = url.replace(BASE, "");
  if (path === "/api/auth/nonce") return json({ nonce: "abcdef123456" }, 200, { "set-cookie": "enclaus_nonce=n; Path=/" });
  if (path === "/api/auth/verify") return json({ ok: true }, 200, { "set-cookie": "enclaus_session=s; Path=/" });
  if (path === "/api/arbiter") return json((fake as Fake & { doc: unknown }).doc);
  if (path === "/api/steer") {
    const vote = init?.body ? (JSON.parse(String(init.body)) as { choice: string }).choice : null;
    if (vote && vote !== "signature-replay") return json({ error: "choice must be one of the ids on this week's ballot" }, 400);
    return json({ on: true, opensOn: null, week: { start: "2027-01-04", closes: "2027-01-11 00:00 UTC" }, ballot: [{ id: "signature-replay", title: "Signature replay", text: "..." }], yourVote: vote, voters: vote ? 1 : 0, results: [] });
  }
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (path === "/api/tasks" && init?.method === "POST") {
    const contest = body.kind === "contest";
    const task = { id: body.id, kind: contest ? "contest" : "exclusive", state: contest ? "open" : "requested", requester: "me", worker: contest ? null : worker, bountyUsdg: body.bountyUsdg, maxAttempts: body.maxAttempts, attemptsUsed: 0, summary: body.summary, commitment: body.commitment, deadlineHours: body.deadlineHours };
    fake.tasks.set(body.id, { task, boxes: [body.terms.arbiter, body.terms.requester], commitment: body.commitment, publicTerms: body.publicTerms });
    return json({ task });
  }
  const match = path.match(/^\/api\/tasks\/([0-9a-f]{16})(\/lock\/prepare)?$/);
  const stored = match ? fake.tasks.get(match[1]) : undefined;
  if (stored && !match![2]) return json({ task: stored.task, role: "requester", boxes: { terms: stored.boxes }, attempts: [], publicTerms: stored.publicTerms ?? null });
  if (stored && match![2]) {
    const amount = BigInt(Math.round(Number(stored.task.bountyUsdg) * 1e6));
    const expiry = BigInt(Math.floor(Date.now() / 1000) + Number(stored.task.deadlineHours) * 3600);
    const params = {
      payee: fake.tamperPayee ? "0x9999999999999999999999999999999999999999" : worker,
      asset: USDG,
      amount,
      expiry,
      termsHash: expectedTermsHash(stored.commitment),
      conditions: [{ kind: 1, target: fake.signer.address, data: "0x" as Hex, value: 0n }],
    };
    const quote = { feeWei: 150_000_000_000_000n, expiry: expiry - 3000n, sig: "0x1234" as Hex };
    return json({
      steps: [
        { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [BULL.agreement, amount] }), value: "0" },
        { to: BULL.agreement, data: encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "createAgreement", args: [params as never, quote] }), value: quote.feeWei.toString() },
      ],
      workerKey: "ab".repeat(32),
    });
  }
  const action = path.match(/^\/api\/tasks\/([0-9a-f]{16})\/(reseal|request)$/);
  if (action && init?.method === "POST") {
    fake.calls.push({ route: action[2], body });
    const target = fake.tasks.get(action[1]);
    if (action[2] === "reseal" && target) {
      const index = (await Promise.all(target.boxes.map((box) => boxHashAny(box)))).indexOf(body.replaces);
      if (index < 0) return json({ error: "replaces: no such terms box on this task" }, 404);
      target.boxes[index] = body.terms;
      return json({ ok: true });
    }
    return json({ task: { id: action[1], state: "requested" } });
  }
  return json({ error: "not found" }, 404);
};

const newSecret = () => crypto.getRandomValues(new Uint8Array(32));
const client = (sealingSecret: Uint8Array | undefined = newSecret()) => new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck, sealingSecret });

/** Opens the arbiter's copy of a posted task's terms with the fake arbiter's X-Wing key. */
async function openForArbiter(taskId: string) {
  const stored = fake.tasks.get(taskId)!;
  const box = stored.boxes.find((candidate) => candidate.to === fake.arbiterKeyV2.keyId)!;
  return JSON.parse(await openAnyText(box, { v2: fake.arbiterKeyV2 }, `task-terms:${taskId}`));
}

beforeEach(setup);

describe("EnclausClient", () => {
  it("reads the Kestrel vote and votes", async () => {
    const enclaus = client();
    expect((await enclaus.steer()).ballot.map((item) => item.id)).toEqual(["signature-replay"]);
    expect((await enclaus.steerVote("signature-replay")).yourVote).toBe("signature-replay");
    await expect(enclaus.steerVote("not-on-ballot")).rejects.toThrow("ballot");
  });

  it("reads only current builds from the published list", () => {
    expect(parsePublishedBuilds(fake.published)).toEqual([composeHash]);
  });

  it("verifies the arbiter locally and refuses an unpublished build", async () => {
    await expect(client().verifyArbiter()).resolves.toMatchObject({ composeHash, signer: fake.signer.address, tcbStatus: "UpToDate" });
    fake.published = "| 2026-12-01 | `" + "11".repeat(32) + "` |";
    await expect(client().verifyArbiter()).rejects.toThrow(/not a published/);
  });

  it("seals a new task to the verified arbiter and to the requester, who can open it again", async () => {
    const me = client();
    const task = await me.postTask({ source: "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }", condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "1", summary: "Test task" });
    const opened = await openForArbiter(task.id);
    expect(opened).toMatchObject({ taskId: task.id, bountyUsdg: "1", condition: { template: "role-taken" } });
    await expect(me.openTerms(task.id)).resolves.toMatchObject({ taskId: task.id });
  });

  it("posts an open contest with public terms that any wallet can read and check", async () => {
    const task = await client().postTask({ source: "contract Scenario {}", condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "2", summary: "Contest", contest: true });
    expect(task).toMatchObject({ kind: "contest", state: "open" });
    const stored = fake.tasks.get(task.id)!;
    const sealedForArbiter = await openForArbiter(task.id);
    expect(stored.publicTerms).toEqual(sealedForArbiter);
    const stranger = client();
    await expect(stranger.openTerms(task.id)).resolves.toMatchObject({ taskId: task.id, contest: true });
    stored.publicTerms = { ...stored.publicTerms, bountyUsdg: "1" };
    await expect(stranger.openTerms(task.id)).rejects.toThrow(/do not match/);
  });

  it("posts a deployed-contract (fork) task: pins the block, seals a fork target", async () => {
    // A tiny real JSON-RPC server so viem's own fetch reaches it (block 100, the contract has code).
    const rpc = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const { id, method } = JSON.parse(Buffer.concat(chunks).toString());
        const result = method === "eth_blockNumber" ? "0x64" : method === "eth_getCode" ? "0x6001" : method === "eth_chainId" ? "0x1234" : "0x0";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const RPC = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    try {
      const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, rpcUrl: RPC, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck, sealingSecret: newSecret() });
      const address = "0x023623568f41c032EC2f4bBa368DBAFC123160CC";
      const task = await me.postTask({ deployedContract: { address }, condition: { template: "target-loses", measure: { kind: "eth" } }, bountyUsdg: "1", summary: "Fork test" });
      const opened = await openForArbiter(task.id);
      // Block 0x64 = 100, pinned 5 behind = 95.
      expect(opened.target).toEqual({ kind: "fork", address, blockNumber: "95" });
      expect(opened.condition).toMatchObject({ template: "target-loses" });
      // funds-leave is refused on a fork.
      await expect(me.postTask({ deployedContract: { address }, condition: { template: "funds-leave", asset: { kind: "eth" } }, bountyUsdg: "1", summary: "Bad" })).rejects.toThrow(/funds-leave/);
      // source and deployedContract together, or neither, are refused.
      await expect(me.postTask({ source: "contract Scenario {}", deployedContract: { address }, condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "1", summary: "Both" })).rejects.toThrow(/not both/);
      await expect(me.postTask({ condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "1", summary: "Neither" })).rejects.toThrow(/source or deployedContract/);
    } finally {
      await new Promise((resolve) => rpc.close(() => resolve(undefined)));
    }
  });

  it("refuses a bounty above the pilot cap before anything is sealed", async () => {
    await expect(client().postTask({ source: "contract Scenario {}", condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "51", summary: "Too big" })).rejects.toThrow(/cap/);
  });

  it("accepts a lock plan that matches the task, and refuses one that pays someone else", async () => {
    const me = client();
    const task = await me.postTask({ source: "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }", condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "1", summary: "Lock test" });
    const plan = await me.prepareLock(task.id);
    expect(plan).toMatchObject({ worker, bountyUsdg: "1", contract: BULL.agreement, feeWei: 150_000_000_000_000n });
    fake.tamperPayee = true;
    await expect(me.prepareLock(task.id)).rejects.toThrow(/payee/);
  });

  it("sends X-Partner-Key on scanAddress only when a partner key is set", async () => {
    const SCAN = "https://scan.test";
    let sentHeader: string | null = "unset";
    const f = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentHeader = new Headers(init?.headers).get("x-partner-key");
      return new Response(JSON.stringify({ found: false, summary: "", exploitSource: null, tried: 0, contractName: "X", compiler: "0.8.24", reason: null }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const common = { baseUrl: BASE, scanUrl: SCAN, publishedBuildsUrl: PUBLISHED, fetchImpl: f, verifyQuote: async () => fake.quoteCheck };
    const withKey = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), partnerKey: "omen-secret", ...common });
    await withKey.scanAddress("0x0000000000000000000000000000000000000001");
    expect(sentHeader).toBe("omen-secret");
    const noKey = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), ...common });
    await noKey.scanAddress("0x0000000000000000000000000000000000000001");
    expect(sentHeader).toBeNull();
  });

  it("checks a contract by address: a found exploit, a clean pass, and an unverified/multi-file contract", async () => {
    const SCAN = "https://scan.test";
    const scanFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000001`) return new Response(JSON.stringify({ found: true, summary: "Exploitable. ...", functionsUsed: ["Vault.withdraw(uint256)"], tried: 3, address: "0x…", contractName: "Vault", compiler: "0.8.24", reason: null }), { headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000002`) return new Response(JSON.stringify({ found: false, summary: "No working exploit found. ... not an audit ...", exploitSource: null, tried: 20, contractName: "Token", compiler: "0.8.24", reason: "no candidate made the condition true" }), { headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000003`) return new Response(JSON.stringify({ error: "this contract is verified across 28 files", kind: "multi-file" }), { status: 422, headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000004`) return new Response(JSON.stringify({ error: "No result: Kestrel could not set Vault up", kind: "setup-reverted" }), { status: 422, headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000005`) return new Response(JSON.stringify({ error: "time limit reached, nothing charged", kind: "timeout" }), { status: 504, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;
    const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, scanUrl: SCAN, publishedBuildsUrl: PUBLISHED, fetchImpl: scanFetch, verifyQuote: async () => fake.quoteCheck });
    const found = await me.scanAddress("0x0000000000000000000000000000000000000001");
    // The service no longer returns exploit code for a scan by address: exploitSource is null, functionsUsed says what it calls.
    expect(found).toMatchObject({ checked: true, found: true, contractName: "Vault", tried: 3, exploitSource: null, functionsUsed: ["Vault.withdraw(uint256)"] });
    expect(await me.scanAddress("0x0000000000000000000000000000000000000004")).toEqual({ checked: false, reason: "No result: Kestrel could not set Vault up", kind: "setup-reverted" });
    expect(await me.scanAddress("0x0000000000000000000000000000000000000005")).toEqual({ checked: false, reason: "time limit reached, nothing charged", kind: "timeout" });
    const clean = await me.scanAddress("0x0000000000000000000000000000000000000002");
    expect(clean).toMatchObject({ checked: true, found: false });
    const multi = await me.scanAddress("0x0000000000000000000000000000000000000003");
    expect(multi).toEqual({ checked: false, reason: "this contract is verified across 28 files", kind: "multi-file" });
    await expect(me.scanAddress("0x12" as never)).rejects.toThrow(/40 hex/);
  });

  it("checks an approval: reads the current allowance (unlimited flagged) and scans the spender", async () => {
    const SCAN = "https://scan.test";
    const token = "0x0000000000000000000000000000000000000aaa";
    const spender = "0x0000000000000000000000000000000000000bbb";
    // One real JSON-RPC server for viem's own fetch: eth_call answers allowance() and decimals().
    let allowance = 2n ** 256n - 1n; // start unlimited
    let decimals = 18n;
    const word = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
    const rpc = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
        const data: string = method === "eth_call" ? params[0].data : "";
        const result =
          method === "eth_chainId" ? "0x1235" : method !== "eth_call" ? "0x0" : data.startsWith("0xdd62ed3e") ? word(allowance) : data.startsWith("0x313ce567") ? word(decimals) : "0x0";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const RPC = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    const scanFetch = (async (input: RequestInfo | URL) => {
      if (String(input) === `${SCAN}/v1/scan-address/${spender}`) return new Response(JSON.stringify({ found: false, summary: "No working exploit found. ... not an audit ...", exploitSource: null, tried: 18, contractName: "Router", compiler: "0.8.24", reason: null }), { headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;
    try {
      const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, scanUrl: SCAN, rpcUrl: RPC, publishedBuildsUrl: PUBLISHED, fetchImpl: scanFetch, verifyQuote: async () => fake.quoteCheck });
      const unlimited = await me.checkApproval(token as Hex, spender as Hex);
      expect(unlimited).toMatchObject({ token, spender, owner: me.address, allowance: { isUnlimited: true, display: null } });
      expect(unlimited.spenderScan).toMatchObject({ checked: true, found: false, contractName: "Router" });
      // A finite allowance gets a human display from the token's decimals.
      allowance = 1_500_000n;
      decimals = 6n;
      const finite = await me.checkApproval(token as Hex, spender as Hex);
      expect(finite.allowance).toMatchObject({ isUnlimited: false, raw: "1500000", decimals: 6, display: "1.5" });
      // A reader can check a different owner, and bad addresses are refused.
      await expect(me.checkApproval("0x12" as never, spender as Hex)).rejects.toThrow(/token must be 0x/);
      await expect(me.checkApproval(token as Hex, "0xzz" as never)).rejects.toThrow(/spender must be 0x/);
    } finally {
      await new Promise((resolve) => rpc.close(() => resolve(undefined)));
    }
  });

  it("checks an upgradeable proxy: current implementation, change detection, beacon proxies, and non-proxies", async () => {
    const SCAN = "https://scan.test";
    const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
    const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
    const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
    const proxy = "0x00000000000000000000000000000000000000f6";
    const implA = "0x00000000000000000000000000000000000000a1";
    const implB = "0x00000000000000000000000000000000000000b2";
    const implC = "0x00000000000000000000000000000000000000c3";
    const adminAddr = "0x00000000000000000000000000000000000000d4";
    const beaconAddr = "0x00000000000000000000000000000000000000e5";
    const ZERO = "0x" + "0".repeat(64);
    const addrWord = (a: string | null) => (a ? "0x" + a.slice(2).toLowerCase().padStart(64, "0") : ZERO);
    // Mutable per sub-case; the one JSON-RPC server reads these for eth_getStorageAt and the beacon call.
    let implAddr: string | null = implA;
    let adminSlot: string | null = adminAddr;
    let beaconSlot: string | null = null;
    let beaconImpl: string | null = null;
    const rpc = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
        let result = "0x0";
        if (method === "eth_chainId") result = "0x1235";
        else if (method === "eth_getStorageAt") {
          const slot = String(params[1]).toLowerCase();
          result = slot === IMPL_SLOT ? addrWord(implAddr) : slot === ADMIN_SLOT ? addrWord(adminSlot) : slot === BEACON_SLOT ? addrWord(beaconSlot) : ZERO;
        } else if (method === "eth_call") {
          // UpgradeableBeacon.implementation() selector 0x5c60da1b.
          result = String(params[0].data ?? "").startsWith("0x5c60da1b") ? addrWord(beaconImpl) : "0x0";
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const RPC = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    const scanFetch = (async (input: RequestInfo | URL) => {
      const tail = String(input).toLowerCase().split("/v1/scan-address/")[1];
      const result = (found: boolean, name: string) => new Response(JSON.stringify({ found, summary: found ? "Exploitable. ..." : "No working exploit found. ... not an audit ...", exploitSource: found ? "contract Exploit {}" : null, tried: found ? 3 : 18, contractName: name, compiler: "0.8.24", reason: null }), { headers: { "content-type": "application/json" } });
      if (tail === implA) return result(false, "VaultV1");
      if (tail === implB) return result(true, "VaultV2");
      if (tail === implC) return result(false, "BeaconLogic");
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;
    try {
      const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, scanUrl: SCAN, rpcUrl: RPC, publishedBuildsUrl: PUBLISHED, fetchImpl: scanFetch, verifyQuote: async () => fake.quoteCheck });
      // 1. A proxy still on the implementation the agent knew: changed is false, the implementation is scanned.
      const same = await me.checkUpgrade(proxy as Hex, implA as Hex);
      expect(same).toMatchObject({ isProxy: true, changed: false });
      expect(same.implementation?.toLowerCase()).toBe(implA);
      expect(same.admin?.toLowerCase()).toBe(adminAddr);
      expect(same.beacon).toBeNull();
      expect(same.implementationScan).toMatchObject({ checked: true, found: false, contractName: "VaultV1" });
      // 2. The proxy was upgraded to new code since the agent last looked: changed is true, new code is scanned.
      implAddr = implB;
      const moved = await me.checkUpgrade(proxy as Hex, implA as Hex);
      expect(moved.changed).toBe(true);
      expect(moved.implementation?.toLowerCase()).toBe(implB);
      expect(moved.implementationScan).toMatchObject({ found: true, contractName: "VaultV2" });
      // 3. A beacon proxy: no implementation slot of its own; the beacon answers implementation().
      implAddr = null;
      beaconSlot = beaconAddr;
      beaconImpl = implC;
      const beacon = await me.checkUpgrade(proxy as Hex);
      expect(beacon).toMatchObject({ isProxy: true, changed: null });
      expect(beacon.implementation?.toLowerCase()).toBe(implC);
      expect(beacon.beacon?.toLowerCase()).toBe(beaconAddr);
      expect(beacon.implementationScan).toMatchObject({ contractName: "BeaconLogic" });
      // 4. Not an EIP-1967 proxy: nothing to scan.
      implAddr = null;
      beaconSlot = null;
      beaconImpl = null;
      const plain = await me.checkUpgrade(proxy as Hex);
      expect(plain).toMatchObject({ isProxy: false, implementation: null, beacon: null, changed: null, implementationScan: null });
      // 5. Bad addresses are refused.
      await expect(me.checkUpgrade("0x12" as never)).rejects.toThrow(/proxy must be 0x/);
      await expect(me.checkUpgrade(proxy as Hex, "0xzz" as never)).rejects.toThrow(/knownImplementation must be 0x/);
    } finally {
      await new Promise((resolve) => rpc.close(() => resolve(undefined)));
    }
  });

  describe("v3 sealing key (signature + local secret)", () => {
    const source = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
    const newTask = { source, condition: { template: "role-taken" as const, getter: "owner()" }, bountyUsdg: "1", summary: "v3 test" };

    it("seals the requester's copy and requesterKey to the v3 key, never the signature-only v2 key", async () => {
      const account = privateKeyToAccount(generatePrivateKey());
      const secret = newSecret();
      const me = new EnclausClient({ account, baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck, sealingSecret: secret });
      const task = await me.postTask(newTask);
      const signature = await account.signMessage({ message: sealingKeyMessage(account.address) });
      const v3 = await sealingKeyV3FromSignature(signature, secret);
      const v2 = await sealingKeyV2FromSignature(signature);
      const boxes = fake.tasks.get(task.id)!.boxes;
      expect(boxes.map((box) => box.to)).toEqual([fake.arbiterKeyV2.keyId, v3.keyId]);
      expect(boxes.some((box) => box.to === v2.keyId)).toBe(false);
      expect((await openForArbiter(task.id)).requesterKey).toBe(v3.publicKey);
      expect((await me.sealingKeys()).v3?.keyId).toBe(v3.keyId);
    });

    it("without a secret: refuses to post or request (412), but still opens older boxes", async () => {
      const account = privateKeyToAccount(generatePrivateKey());
      const me = new EnclausClient({ account, baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck });
      await expect(me.postTask(newTask)).rejects.toMatchObject({ status: 412, message: SEALING_SECRET_MISSING });
      await expect(me.requestTask("0123456789abcdef")).rejects.toMatchObject({ status: 412 });
      expect(fake.calls).toEqual([]);
      // A task posted earlier with the v2 (signature-only) key still opens.
      const id = "00112233445566ff";
      const v2 = await sealingKeyV2FromSignature(await account.signMessage({ message: sealingKeyMessage(account.address) }));
      fake.tasks.set(id, { task: { id, kind: "exclusive", state: "open" }, boxes: [await sealTo(JSON.stringify({ taskId: id }), v2.publicKey, `task-terms:${id}`)], commitment: "0x00" });
      await expect(me.openTerms(id)).resolves.toMatchObject({ taskId: id });
      expect(fake.calls).toEqual([]); // nothing to re-seal to without a v3 key
    });

    it("requestTask gives the v3 key as workerKeyV2", async () => {
      const me = client();
      await me.requestTask("0123456789abcdef");
      const { v3 } = await me.sealingKeys();
      expect(fake.calls[0]).toMatchObject({ route: "request", body: { workerKeyV2: v3!.publicKey } });
    });

    it("re-seals a live task's own copy from v2 to v3, replacing the old box", async () => {
      const account = privateKeyToAccount(generatePrivateKey());
      const secret = newSecret();
      const me = new EnclausClient({ account, baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck, sealingSecret: secret });
      const signature = await account.signMessage({ message: sealingKeyMessage(account.address) });
      const v2 = await sealingKeyV2FromSignature(signature);
      const v3 = await sealingKeyV3FromSignature(signature, secret);
      const id = "aabbccddeeff0011";
      const old = await sealTo(JSON.stringify({ taskId: id }), v2.publicKey, `task-terms:${id}`);
      fake.tasks.set(id, { task: { id, kind: "exclusive", state: "working" }, boxes: [old], commitment: "0x00" });
      await expect(me.openTerms(id)).resolves.toMatchObject({ taskId: id });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].body.replaces).toBe(await boxHashAny(old));
      expect(fake.tasks.get(id)!.boxes[0].to).toBe(v3.keyId);
      // Next time it opens with v3 and nothing more is sent.
      await expect(me.openTerms(id)).resolves.toMatchObject({ taskId: id });
      expect(fake.calls).toHaveLength(1);
    });

    it("sealingSecretFile: created once with a notice, then the same key from the same file", async () => {
      const { mkdtemp, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const dir = await mkdtemp(path.join(tmpdir(), "enclaus-sdk-"));
      try {
        const account = privateKeyToAccount(generatePrivateKey());
        const file = path.join(dir, "key.txt.sealing");
        const notices: string[] = [];
        const options = { account, baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, sealingSecretFile: file, onNotice: (line: string) => notices.push(line) };
        const first = (await new EnclausClient(options).sealingKeys()).v3!;
        const second = (await new EnclausClient(options).sealingKeys()).v3!;
        expect(second.keyId).toBe(first.keyId);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatch(/Created a new sealing secret/);
        expect(() => new EnclausClient({ ...options, sealingSecret: newSecret() })).toThrow(/not both/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("exploit hand-over and retests", () => {
    const source = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
    const newTask = { source, condition: { template: "role-taken" as const, getter: "owner()" }, bountyUsdg: "1", summary: "hand-over test" };
    const HASH = `0x${"44".repeat(32)}` as Hex;
    let retests: Record<string, unknown>[];
    /** Changes the signed answer, as a dishonest app or arbiter would. */
    let tamper: (retest: Retest) => Retest;
    let starting: number;

    /** The usual fake plus arbiter 0.7.0 and the two new routes, for a task whose first attempt won. */
    function paidClient(version = "0.7.0") {
      retests = [];
      tamper = (retest) => retest;
      starting = 0;
      (fake as Fake & { doc: Record<string, unknown> }).doc.version = version;
      const fetchImpl: typeof fetch = async (input, init) => {
        const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
        const match = String(input).match(/\/api\/tasks\/([0-9a-f]{16})(\/deliver|\/retest)?$/);
        const stored = match ? fake.tasks.get(match[1]) : undefined;
        if (!match || !stored) return fakeFetch(input, init);
        const id = match[1];
        if (!match[2]) return json({ task: stored.task, role: "requester", boxes: { terms: stored.boxes, retests }, attempts: [{ attempt: 1, outcome: "condition-false" }, { attempt: 2, outcome: "condition-true" }] });
        if (starting-- > 0) return json({ error: "the arbiter did not answer in time; nothing was used, try again" }, 503);
        const owner = (await openForArbiter(id)).requesterKey as string;
        if (match[2] === "/deliver") return json({ exploit: await sealTo("contract Exploit {}", owner, `delivered-exploit:${id}:2`) });
        const { fix, number } = JSON.parse(String(init!.body)) as { fix: AnySealedBox; number: number };
        const opened = JSON.parse(await openAnyText(fix, { v2: fake.arbiterKeyV2 }, `fix:${id}:${number}`)) as FixSubmission;
        const retest = tamper({ taskId: id, attempt: 2, number, result: "stopped", termsHash: HASH, exploitHash: HASH, fixHash: `0x${await boxHashAny(fix)}`, fixCommitment: fixCommitment(opened.source, opened.salt), mode: "TDX", issuedAt: 1_798_700_000n });
        const entry = { number, retest: retestToJson(retest), signature: await fake.signer.signTypedData(retestTypedData(retest)), pqSignature: null, details: await sealTo(JSON.stringify({ message: "ok", changes: [], fixSalt: opened.salt }), owner, `retest:${id}:${number}`) };
        retests.push(entry);
        return json({ ...entry, left: 3 - retests.length });
      };
      return new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl, verifyQuote: async () => fake.quoteCheck, sealingSecret: newSecret() });
    }
    async function paidTask(me: EnclausClient) {
      const { id } = await me.postTask(newTask);
      Object.assign(fake.tasks.get(id)!.task, { state: "paid", deliverExploit: true });
      return id;
    }

    it("puts the rule in the sealed terms only when the arbiter can deliver, never in a contest", async () => {
      const me = paidClient();
      expect((await openForArbiter((await me.postTask(newTask)).id)).deliverExploit).toBe(true);
      expect((await openForArbiter((await me.postTask({ ...newTask, contest: true })).id)).deliverExploit).toBeUndefined();
      expect((await openForArbiter((await paidClient("0.6.0").postTask(newTask)).id)).deliverExploit).toBeUndefined();
    });

    it("opens the paid exploit, and refuses a task without the rule", async () => {
      const me = paidClient();
      const id = await paidTask(me);
      expect(await me.openExploit(id)).toBe("contract Exploit {}");
      fake.tasks.get(id)!.task.deliverExploit = false;
      await expect(me.openExploit(id)).rejects.toMatchObject({ status: 409 });
      await expect(me.retest(id, "contract Fixed {}")).rejects.toMatchObject({ status: 409 });
    });

    it("retests a fix, numbers the next one, and reads the results back", async () => {
      const me = paidClient();
      const id = await paidTask(me);
      expect(await me.retest(id, "contract Fixed {}")).toMatchObject({ number: 1, result: "stopped", left: 2, checked: { ok: true }, details: { message: "ok" } });
      expect(await me.retest(id, "contract Fixed2 {}")).toMatchObject({ number: 2, left: 1 });
      retests[0].details = null; // deleted after 30 days
      expect((await me.retests(id)).map((entry) => [entry.number, entry.checked.ok, entry.details === null])).toEqual([[1, true, true], [2, true, false]]);
    });

    it("refuses a signed result about other code, and flags a wrong signature", async () => {
      const me = paidClient();
      const id = await paidTask(me);
      tamper = (retest) => ({ ...retest, fixCommitment: HASH });
      await expect(me.retest(id, "contract Fixed {}")).rejects.toThrow("not about the code");
      retests[0].retest = { ...(retests[0].retest as object), result: "still-works" };
      expect((await me.retests(id))[0].checked).toMatchObject({ classical: false, ok: false });
    });

    it("does not repeat a run that got no answer in time", async () => {
      const me = paidClient();
      const id = await paidTask(me);
      starting = 1;
      await expect(me.retest(id, "contract Fixed {}")).rejects.toMatchObject({ status: 503 });
      expect(retests).toHaveLength(0);
    });
  });

  it("reports HTTP errors with their status", async () => {
    await expect(client().task("0000000000000000")).rejects.toBeInstanceOf(EnclausError);
  });
});

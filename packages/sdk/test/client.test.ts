// EnclausClient against an in-memory stand-in for enclaus.dev: the arbiter must verify locally
// before anything is sealed to it, a posted task can be opened again by its requester, and a lock
// plan is refused when the escrow transactions do not match the task.
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { type Hex, encodeFunctionData, erc20Abi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type QuoteCheck, type SealedBox, generateKeyPair, openText, reportDataOf } from "@enclaus/core";
import { AGREEMENT_ABI, BULL, USDG, expectedTermsHash } from "@enclaus/escrow";
import { EnclausClient, EnclausError, parsePublishedBuilds } from "../src/index.ts";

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
  signer: ReturnType<typeof privateKeyToAccount>;
  quoteCheck: QuoteCheck;
  published: string;
  tasks: Map<string, { task: Record<string, unknown>; boxes: SealedBox[]; commitment: Hex; publicTerms?: Record<string, unknown> }>;
  tamperPayee: boolean;
}
let fake: Fake;

async function setup() {
  const arbiterKey = await generateKeyPair(true);
  const signer = privateKeyToAccount(generatePrivateKey());
  const events = [runtimeEvent("app-id", "11".repeat(20)), runtimeEvent("compose-hash", composeHash)];
  let rtmr = Buffer.alloc(48);
  for (const e of events) rtmr = sha384(rtmr, Buffer.from(e.digest, "hex"));
  const reportData = new Uint8Array(64);
  reportData.set(Buffer.from(reportDataOf(arbiterKey.publicKey, signer.address).slice(2), "hex"));
  fake = {
    arbiterKey,
    signer,
    quoteCheck: { status: "UpToDate", reportData, rtMr3: new Uint8Array(rtmr) },
    published: `| Date | Compose hash |\n|---|---|\n| 2026-12-01 | \`${composeHash}\` | current |\n| 2026-11-30 (retired) | \`${"00".repeat(32)}\` | old |\n`,
    tasks: new Map(),
    tamperPayee: false,
  };
  (fake as Fake & { doc: unknown }).doc = { mode: "TDX", sealingPublicKey: arbiterKey.publicKey, signer: signer.address, quote: "00", eventLog: JSON.stringify(events), appCompose, composeHash };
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
  return json({ error: "not found" }, 404);
};

const client = () => new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck });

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
    const stored = fake.tasks.get(task.id)!;
    const toArbiter = stored.boxes.find((box) => box.to === fake.arbiterKey.publicKey)!;
    const opened = JSON.parse(await openText(toArbiter, fake.arbiterKey.privateKey, `task-terms:${task.id}`));
    expect(opened).toMatchObject({ taskId: task.id, bountyUsdg: "1", condition: { template: "role-taken" } });
    await expect(me.openTerms(task.id)).resolves.toMatchObject({ taskId: task.id });
  });

  it("posts an open contest with public terms that any wallet can read and check", async () => {
    const task = await client().postTask({ source: "contract Scenario {}", condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "2", summary: "Contest", contest: true });
    expect(task).toMatchObject({ kind: "contest", state: "open" });
    const stored = fake.tasks.get(task.id)!;
    const sealedForArbiter = JSON.parse(await openText(stored.boxes.find((box) => box.to === fake.arbiterKey.publicKey)!, fake.arbiterKey.privateKey, `task-terms:${task.id}`));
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
      const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, rpcUrl: RPC, publishedBuildsUrl: PUBLISHED, fetchImpl: fakeFetch, verifyQuote: async () => fake.quoteCheck });
      const address = "0x023623568f41c032EC2f4bBa368DBAFC123160CC";
      const task = await me.postTask({ deployedContract: { address }, condition: { template: "target-loses", measure: { kind: "eth" } }, bountyUsdg: "1", summary: "Fork test" });
      const stored = fake.tasks.get(task.id)!;
      const opened = JSON.parse(await openText(stored.boxes.find((box) => box.to === fake.arbiterKey.publicKey)!, fake.arbiterKey.privateKey, `task-terms:${task.id}`));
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
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000001`) return new Response(JSON.stringify({ found: true, summary: "Exploitable. ...", exploitSource: "contract Exploit {}", tried: 3, address: "0x…", contractName: "Vault", compiler: "0.8.24", reason: null }), { headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000002`) return new Response(JSON.stringify({ found: false, summary: "No working exploit found. ... not an audit ...", exploitSource: null, tried: 20, contractName: "Token", compiler: "0.8.24", reason: "no candidate made the condition true" }), { headers: { "content-type": "application/json" } });
      if (u === `${SCAN}/v1/scan-address/0x0000000000000000000000000000000000000003`) return new Response(JSON.stringify({ error: "this contract is verified across 28 files", kind: "multi-file" }), { status: 422, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;
    const me = new EnclausClient({ account: privateKeyToAccount(generatePrivateKey()), baseUrl: BASE, scanUrl: SCAN, publishedBuildsUrl: PUBLISHED, fetchImpl: scanFetch, verifyQuote: async () => fake.quoteCheck });
    const found = await me.scanAddress("0x0000000000000000000000000000000000000001");
    expect(found).toMatchObject({ checked: true, found: true, contractName: "Vault", tried: 3 });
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

  it("reports HTTP errors with their status", async () => {
    await expect(client().task("0000000000000000")).rejects.toBeInstanceOf(EnclausError);
  });
});

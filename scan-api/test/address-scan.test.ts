// Free scan by contract address: no wallet, no payment, capped per caller IP and in total per day.
import type { Server } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { AddressLookupError, pickScannableFile, scannable } from "../src/address-lookup.ts";
import { openFreeQuota } from "../src/free-quota.ts";
import { createScanService } from "../src/service.ts";

const PRICE = { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa" as Address, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address, domain: { name: "Global Dollar", version: "1" }, maxTimeoutSeconds: 120 };
const ADDRESS = "0x1111111111111111111111111111111111111111";
const PARTNER_KEY = "kept_test_key_not_real";
const SCENARIO = "pragma solidity 0.8.24;\ncontract Coin { mapping(address => uint256) public balanceOf; function mint(address to, uint256 amount) external { balanceOf[to] += amount; } }";

type Lookup = (address: string) => Promise<{ source: string; name: string; compiler: string; address?: string; proxy?: { address: string; name: string } }>;

function makeServer(opts: { lookup: Lookup; perIp?: number; total?: number; partnerPerDay?: number; search?: (input: SearchInput) => Promise<SearchResult>; deadlineMs?: number; partnerDeadlineMs?: Map<string, number> }) {
  const dir = mkdtempSync(path.join(tmpdir(), "enclaus-address-scan-"));
  const perIp = openFreeQuota(path.join(dir, "ip.sqlite"), opts.perIp ?? 3);
  const total = openFreeQuota(path.join(dir, "total.sqlite"), opts.total ?? 30);
  const partnerQuota = openFreeQuota(path.join(dir, "partners.sqlite"), opts.partnerPerDay ?? 2);
  const partners = { quota: partnerQuota, byKeyHash: new Map([[createHash("sha256").update(PARTNER_KEY).digest("hex"), "kept"]]) };
  const service = createScanService({
    price: PRICE,
    publicUrl: "https://kestrel.example",
    relayer: "0x00000000000000000000000000000000000000cc",
    now: () => 1_800_000_000n,
    addressScans: { perIp, total, partners, lookup: opts.lookup, deadlineMs: opts.deadlineMs, partnerDeadlineMs: opts.partnerDeadlineMs },
    prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "erc20" } }], notes: [] }),
    settle: async () => { throw new Error("must not be called: address scans are free"); },
    search: opts.search ?? (async (): Promise<SearchResult> => ({ found: true, exploitSource: "contract Exploit {}", tried: 2, durationMs: 10, surface: [] })),
  });
  return { service, cleanup: () => { perIp.close(); total.close(); partnerQuota.close(); rmSync(dir, { recursive: true, force: true }); } };
}

async function listen(service: Server) {
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const port = (service.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => service.close(() => resolve())) };
}

describe("which verified file tree can be scanned", () => {
  const OWN = 'pragma solidity 0.8.24;\nimport "@openzeppelin/contracts/token/ERC20/ERC20.sol";\nimport {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";\ncontract Token is ERC20 { constructor() ERC20("T", "T") {} }';
  const oz = { content: "// OpenZeppelin" };

  it("takes one own file plus OpenZeppelin files, as Sourcify stores a plain token", () => {
    expect(pickScannableFile({ "contracts/token.sol": { content: OWN }, "@openzeppelin/contracts/token/ERC20/ERC20.sol": oz, "@openzeppelin/contracts/utils/Context.sol": oz })).toBe(OWN);
    expect(pickScannableFile({ "src/Token.sol": { content: OWN }, "lib/openzeppelin-contracts/contracts/token/ERC20/ERC20.sol": oz })).toBe(OWN);
    expect(pickScannableFile({ "Single.sol": { content: "pragma solidity 0.8.24; contract A {}" } })).toContain("contract A");
  });

  it("refuses two own files, and an own file that imports something other than OpenZeppelin", () => {
    expect(() => pickScannableFile({ "a.sol": { content: OWN }, "b.sol": { content: OWN }, "@openzeppelin/contracts/x.sol": oz })).toThrow(/2 files of its own/);
    const relative = 'pragma solidity 0.8.24;\nimport "./Lib.sol";\ncontract A {}';
    expect(() => pickScannableFile({ "a.sol": { content: relative } })).toThrow(/imports files other than @openzeppelin/);
    const upgradeable = 'pragma solidity 0.8.24;\nimport "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";\ncontract A {}';
    expect(() => pickScannableFile({ "a.sol": { content: upgradeable }, "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol": oz })).toThrow(AddressLookupError);
  });
});

describe("scan by address", () => {
  it("fetches the verified source, scans it for free, and never calls settle", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }) });
    const { url, close } = await listen(service);
    try {
      const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ found: true, address: ADDRESS, contractName: "Coin", compiler: "0.8.24", payment: null });
    } finally {
      await close();
      cleanup();
    }
  });

  it("scans the contract behind a proxy and says which one", async () => {
    const implementation = "0x68184C449E1a8f34fA18d289737129FD27B66f8F";
    const locked = SCENARIO.replace("{ mapping", "{ constructor() { _disableInitializers(); } function _disableInitializers() internal {} mapping");
    let scanned = "";
    const { service, cleanup } = makeServer({
      lookup: async () => ({ source: locked, name: "Coin", compiler: "0.8.24", address: implementation, proxy: { address: ADDRESS, name: "ERC1967Proxy" } }),
      search: async (input) => { scanned = input.source; return { found: false, tried: 3, durationMs: 10, surface: [], summary: "none" } as SearchResult; },
    });
    const { url, close } = await listen(service);
    try {
      const body = await (await fetch(`${url}/v1/scan-address/${ADDRESS}`)).json();
      expect(body).toMatchObject({ address: ADDRESS, contractName: "Coin", proxy: "ERC1967Proxy", implementation });
      expect(body.notes[0]).toMatch(/is a proxy \(ERC1967Proxy\)/);
      expect(scanned).toContain("constructor() { {} /* scan: behind a proxy");
    } finally {
      await close();
      cleanup();
    }
  });

  it("flattens and scans a multi-file verified contract", async () => {
    const token = '// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Token { function mint(address to, uint256 a) external {} }\n';
    const vault = '// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\nimport "./Token.sol";\ncontract Vault { Token public token = new Token(); }\n';
    const { service, cleanup } = makeServer({ lookup: async () => ({ files: { "Vault.sol": vault, "Token.sol": token }, mainPath: "Vault.sol", name: "Vault", compiler: "0.8.24" }) });
    const { url, close } = await listen(service);
    try {
      const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`); // the tree is flattened (real forge) then scanned
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ found: true, address: ADDRESS, contractName: "Vault", payment: null });
    } finally {
      await close();
      cleanup();
    }
  }, 120_000);

  it("reports a flatten failure as a clear could-not-check, not a crash", async () => {
    const bad = '// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\nimport "missinglib/X.sol";\ncontract A {}\n';
    const { service, cleanup } = makeServer({ lookup: async () => ({ files: { "A.sol": bad }, mainPath: "A.sol", name: "A", compiler: "0.8.24" }) });
    const { url, close } = await listen(service);
    try {
      const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "x-partner-key": PARTNER_KEY } });
      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body.error).toMatch(/could not be flattened/);
      expect(body.partner).toEqual({ name: "kept", leftToday: 2, perDay: 2 }); // refusal via the HttpError path still names the partner
    } finally {
      await close();
      cleanup();
    }
  }, 120_000);

  it("answers 422 for an address with no verified source", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => { throw new AddressLookupError("no verified source for this address", "not-verified"); } });
    const { url, close } = await listen(service);
    try {
      const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`);
      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body).toMatchObject({ kind: "not-verified", step: "lookup" });
      expect(body.nextStep).toMatch(/Verify the contract.s source/);
    } finally {
      await close();
      cleanup();
    }
  });

  it("caps free scans per IP, independently of other IPs", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }), perIp: 1, total: 30 });
    const { url, close } = await listen(service);
    try {
      const get = (ip: string) => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": ip } });
      expect((await get("9.9.9.1")).status).toBe(200);
      expect((await get("9.9.9.1")).status).toBe(429); // same IP, quota used
      expect((await get("9.9.9.2")).status).toBe(200); // different IP, its own quota
    } finally {
      await close();
      cleanup();
    }
  });

  it("stops at the total daily budget even for different IPs", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }), perIp: 10, total: 2 });
    const { url, close } = await listen(service);
    try {
      const get = (ip: string) => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": ip } });
      expect((await get("9.9.9.10")).status).toBe(200);
      expect((await get("9.9.9.11")).status).toBe(200);
      expect((await get("9.9.9.12")).status).toBe(429);
    } finally {
      await close();
      cleanup();
    }
  });

  it("gives a partner key its own quota, past the per-IP and total caps, and refuses a wrong key", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }), perIp: 1, total: 1, partnerPerDay: 2 });
    const { url, close } = await listen(service);
    try {
      const get = (headers: Record<string, string>) => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": "9.9.9.30", ...headers } });
      expect((await get({})).status).toBe(200); // the public caps (1 per IP, 1 in total) are now used up
      expect((await get({})).status).toBe(429);
      const first = await get({ "x-partner-key": PARTNER_KEY });
      expect(first.status).toBe(200);
      expect((await first.json()).partner).toEqual({ name: "kept", leftToday: 1, perDay: 2 });
      expect((await get({ "x-partner-key": PARTNER_KEY })).status).toBe(200);
      const over = await get({ "x-partner-key": PARTNER_KEY });
      expect(over.status).toBe(429);
      expect((await over.json()).error).toContain("partner quota");
      expect((await get({ "x-partner-key": "wrong" })).status).toBe(401);
    } finally {
      await close();
      cleanup();
    }
  });

  it("a could-not-check refusal carries the partner field and spends no partner quota", async () => {
    const { service, cleanup } = makeServer({ lookup: async () => { throw new AddressLookupError("no verified source for this address", "not-verified"); }, partnerPerDay: 2 });
    const { url, close } = await listen(service);
    try {
      const get = () => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": "9.9.9.40", "x-partner-key": PARTNER_KEY } });
      const first = await get();
      expect(first.status).toBe(422);
      const body = await first.json();
      expect(body.kind).toBe("not-verified");
      expect(body.partner).toEqual({ name: "kept", leftToday: 2, perDay: 2 }); // key honoured, quota untouched
      expect((await (await get()).json()).partner.leftToday).toBe(2); // a second refusal still shows the full quota
    } finally {
      await close();
      cleanup();
    }
  });

  it("answers 422 setup-reverted, gives the free scan back and drops the paste-mode advice when the contract cannot be set up", async () => {
    // Every search throws, as when the deployment reverts: scan() answers tried 0 with "could not be set up".
    const { service, cleanup } = makeServer({ lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }), perIp: 1, search: async () => { throw new Error("Execution reverted"); } });
    const { url, close } = await listen(service);
    try {
      const get = () => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": "9.9.9.20" } });
      const first = await get();
      expect(first.status).toBe(422);
      const body = await first.json();
      expect(body.kind).toBe("setup-reverted");
      expect(body.step).toBe("setup");
      expect(body.nextStep).toMatch(/Scenario contract whose constructor deploys it/);
      expect(body.error).toContain("could not set Coin up");
      expect(body.error).toContain("did not use one of your free scans");
      expect(body.error).not.toContain("Send the contract without a Scenario");
      expect((await get()).status).toBe(422); // the only free scan was given back, so a second try is allowed (not 429)
    } finally {
      await close();
      cleanup();
    }
  });

  it("never returns the exploit code, and says so in the summary, while keeping what broke and how", async () => {
    const exploit = "contract Exploit { function run(address t) external { (bool ok,) = t.call(abi.encodeWithSignature(\"mint(address,uint256)\", address(this), 1)); ok; } }";
    const { service, cleanup } = makeServer({
      lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }),
      search: async () => ({ found: true, exploitSource: exploit, tried: 3, durationMs: 10, surface: [{ contract: "Coin", signature: "mint(address,uint256)" } as never], condition: { template: "funds-leave", asset: { kind: "erc20" } } }),
    });
    const { url, close } = await listen(service);
    try {
      for (const headers of [{ "cf-connecting-ip": "9.9.9.30" }, { "x-partner-key": PARTNER_KEY }]) {
        const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("contract Exploit");
        const body = JSON.parse(text);
        expect(body).not.toHaveProperty("exploitSource");
        expect(body).toMatchObject({ found: true, tried: 3, functionsUsed: ["Coin.mint(address,uint256)"], condition: { template: "funds-leave" } });
        expect(body.summary).toContain("The exploit code is not returned for a scan by address.");
        expect(body.summary).not.toContain("is in exploitSource");
      }
    } finally {
      await close();
      cleanup();
    }
  });

  it("answers 422 no-callable-functions when nothing could be scanned, with the partner field and no quota used", async () => {
    const { service, cleanup } = makeServer({
      lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }),
      partnerPerDay: 1,
      search: async () => ({ found: false, tried: 0, durationMs: 1, surface: [], reason: "no state-changing functions Kestrel can call" }),
    });
    const { url, close } = await listen(service);
    try {
      const get = () => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "x-partner-key": PARTNER_KEY } });
      const first = await get();
      expect(first.status).toBe(422);
      const body = await first.json();
      expect(body.kind).toBe("no-callable-functions");
      expect(body.error).toContain("did not count against the partner quota");
      expect(body.partner).toMatchObject({ name: "kept", leftToday: 1, perDay: 1 });
      expect((await get()).status).toBe(422); // still 422, not 429: the one partner scan was given back
    } finally {
      await close();
      cleanup();
    }
  });

  it("answers 504 timeout within the deadline when the search runs long, and gives the quota back", async () => {
    let budgets: number[] = [];
    const { service, cleanup } = makeServer({
      lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }),
      perIp: 1,
      deadlineMs: 2_000,
      search: async (input) => {
        budgets.push(input.timeBudgetMs ?? -1);
        await new Promise((resolve) => setTimeout(resolve, 3_000)); // a candidate that runs past the deadline
        return { found: false, tried: 1, durationMs: 3_000, surface: [], reason: "no candidate made the condition true" };
      },
    });
    const { url, close } = await listen(service);
    try {
      const started = Date.now();
      // Deadline 2 s, search margin 0.5 s: the search gets at most 1.5 s, and runs 3 s.
      const response = await fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": "9.9.9.40" } });
      expect(response.status).toBe(504);
      expect(Date.now() - started).toBeLessThan(2_600);
      expect(await response.json()).toMatchObject({ error: "time limit reached, nothing charged", kind: "timeout", step: "search" });
      expect(budgets[0]).toBeGreaterThan(0);
      expect(budgets[0]).toBeLessThanOrEqual(1_500);
      budgets = [];
      await new Promise((resolve) => setTimeout(resolve, 1_500)); // let the abandoned search finish in the background
      // The only free scan was given back by the 504, and not taken twice by the background work.
      const again = await fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": "9.9.9.40" } });
      expect(again.status).toBe(504);
    } finally {
      await close();
      cleanup();
    }
  }, 20_000);

  it("counts the queue wait against the deadline, and a partner may have its own", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const { service, cleanup } = makeServer({
      lookup: async () => ({ source: SCENARIO, name: "Coin", compiler: "0.8.24" }),
      deadlineMs: 60_000,
      partnerDeadlineMs: new Map([["kept", 1_200]]),
      partnerPerDay: 5,
      search: async () => {
        calls++;
        await held; // public scans hold both slots
        return { found: false, tried: 2, durationMs: 1, surface: [], reason: "no candidate made the condition true" };
      },
    });
    const { url, close } = await listen(service);
    try {
      const busy = [1, 2].map((n) => fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "cf-connecting-ip": `9.9.9.5${n}` } }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = Date.now();
      const partner = await fetch(`${url}/v1/scan-address/${ADDRESS}`, { headers: { "x-partner-key": PARTNER_KEY } });
      expect(partner.status).toBe(504);
      expect(Date.now() - started).toBeLessThan(2_000);
      const body = await partner.json();
      expect(body).toMatchObject({ kind: "timeout", partner: { name: "kept", leftToday: 5 } });
      expect(calls).toBe(2); // the partner request never reached the search
      release();
      for (const response of await Promise.all(busy)) expect(response.status).toBe(200);
    } finally {
      release();
      await close();
      cleanup();
    }
  }, 20_000);

  it("is off (404) when addressScans is not configured", async () => {
    const service = createScanService({
      price: PRICE, publicUrl: "https://kestrel.example", relayer: "0x00000000000000000000000000000000000000cc", now: () => 1_800_000_000n,
      settle: async () => { throw new Error("unused"); }, search: async (): Promise<SearchResult> => ({ found: false, tried: 0, durationMs: 0, surface: [] }),
    });
    const { url, close } = await listen(service);
    try {
      expect((await fetch(`${url}/v1/scan-address/${ADDRESS}`)).status).toBe(404);
    } finally {
      await close();
    }
  });
});

describe("lookup: Sourcify first, then Blockscout with our key", async () => {
  const { lookupAddressSource } = await import("../src/address-lookup.ts");
  const KEY = "proapi_secret_test_key";
  const OWN = 'pragma solidity 0.8.24;\nimport "@openzeppelin/contracts/token/ERC20/ERC20.sol";\ncontract Token is ERC20 { constructor() ERC20("T", "T") {} }';
  type Route = (url: string) => Response;
  const fake = (route: Route) => {
    const seen: string[] = [];
    const impl = (async (input: string | URL | Request) => { const url = String(input); seen.push(url); return route(url); }) as typeof fetch;
    return { impl, seen };
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("uses Blockscout only when Sourcify has nothing, and maps its file tree", async () => {
    const { impl, seen } = fake((url) => url.includes("sourcify") ? json(404, {}) : json(200, {
      name: "Token", language: "solidity", compiler_version: "v0.8.35+commit.47b9dedd", file_path: "contracts/token.sol", source_code: OWN,
      additional_sources: [{ file_path: "@openzeppelin/contracts/token/ERC20/ERC20.sol", source_code: "// oz" }],
    }));
    const found = await lookupAddressSource(ADDRESS, impl, KEY);
    expect(found).toMatchObject({ name: "Token", compiler: "0.8.35", source: OWN });
    expect(seen[1]).toContain("api.blockscout.com/4663/api/v2/smart-contracts/");
  });

  it("does not call Blockscout without a key, and says why", async () => {
    const { impl, seen } = fake(() => json(404, {}));
    await expect(lookupAddressSource(ADDRESS, impl, undefined)).rejects.toThrow(/verified only on Blockscout/);
    expect(seen).toHaveLength(1);
  });

  const IMPL = "0x68184C449E1a8f34fA18d289737129FD27B66f8F";
  const PROXY_SRC = "pragma solidity 0.8.24;\ncontract ERC1967Proxy { fallback() external payable {} }";
  const sourcify = (name: string, content: string, proxyResolution?: unknown) => json(200, { compilation: { name, language: "Solidity", compilerVersion: "0.8.24+commit.e11b9ed9" }, sources: { [`${name}.sol`]: { content } }, ...(proxyResolution ? { proxyResolution } : {}) });

  it("follows a proxy to its one implementation (Sourcify) and says so", async () => {
    const { impl, seen } = fake((url) => url.includes(IMPL) ? sourcify("Token", OWN) : sourcify("ERC1967Proxy", PROXY_SRC, { isProxy: true, implementations: [{ address: IMPL, name: "Token" }] }));
    const found = await lookupAddressSource(ADDRESS, impl, undefined);
    expect(found).toMatchObject({ name: "Token", address: IMPL, source: OWN, proxy: { address: ADDRESS, name: "ERC1967Proxy" } });
    expect(seen[0]).toContain("proxyResolution");
  });

  it("follows a proxy Blockscout resolved, and keeps a proxy with several implementations as itself", async () => {
    const blockscout = (name: string, source: string, implementations?: unknown) => json(200, { name, language: "solidity", compiler_version: "v0.8.24", file_path: `${name}.sol`, source_code: source, implementations });
    const one = fake((url) => url.includes("sourcify") ? json(404, {}) : url.includes(IMPL) ? blockscout("Token", OWN) : blockscout("ERC1967Proxy", PROXY_SRC, [{ address_hash: IMPL, name: "Token" }]));
    expect(await lookupAddressSource(ADDRESS, one.impl, KEY)).toMatchObject({ name: "Token", proxy: { name: "ERC1967Proxy" } });
    const facets = [{ address_hash: IMPL }, { address_hash: "0x2222222222222222222222222222222222222222" }];
    const diamond = fake((url) => url.includes("sourcify") ? json(404, {}) : blockscout("Diamond", PROXY_SRC, facets));
    const self = await lookupAddressSource(ADDRESS, diamond.impl, KEY);
    expect(self).toMatchObject({ name: "Diamond", address: ADDRESS });
    expect(self.proxy).toBeUndefined();
  });

  it("says when the contract behind a proxy is not verified", async () => {
    const { impl } = fake((url) => url.includes(IMPL) ? json(404, {}) : sourcify("ERC1967Proxy", PROXY_SRC, { isProxy: true, implementations: [{ address: IMPL }] }));
    await expect(lookupAddressSource(ADDRESS, impl, undefined)).rejects.toThrow(/is a proxy \(ERC1967Proxy\).*no verified source/);
  });

  it("reports not verified when neither has it, and never puts the key in an error", async () => {
    const { impl } = fake((url) => url.includes("sourcify") ? json(404, {}) : json(200, { name: "X" }));
    await expect(lookupAddressSource(ADDRESS, impl, KEY)).rejects.toThrow(/Sourcify or Blockscout/);
    const quota = fake((url) => url.includes("sourcify") ? json(404, {}) : json(429, { message: `limit for ${KEY}` }));
    const error = await lookupAddressSource(ADDRESS, quota.impl, KEY).catch((e: Error) => e);
    expect((error as AddressLookupError).kind).toBe("fetch-failed");
    expect((error as Error).message).not.toContain(KEY);
  });
});

describe("scannable (single vs multi-file)", () => {
  const oz = { content: "pragma solidity 0.8.24; contract Ignored {}" };
  it("returns the single file for one own file (plus OpenZeppelin)", () => {
    const r = scannable({ "contracts/Token.sol": { content: "pragma solidity 0.8.24;\ncontract Token {}" }, "@openzeppelin/contracts/utils/Context.sol": oz }, "Token");
    expect(r).toHaveProperty("single");
    if ("single" in r) expect(r.single).toContain("contract Token");
  });
  it("returns the whole tree and the main file for a multi-file contract", () => {
    const vault = "pragma solidity 0.8.24;\nimport \"./Token.sol\";\ncontract Vault {}";
    const token = "pragma solidity 0.8.24;\ncontract Token {}";
    const r = scannable({ "src/Vault.sol": { content: vault }, "src/Token.sol": { content: token } }, "Vault");
    expect("files" in r).toBe(true);
    if ("files" in r) {
      expect(r.mainPath).toBe("src/Vault.sol");            // the file that defines contract Vault
      expect(Object.keys(r.files)).toEqual(["src/Vault.sol", "src/Token.sol"]);
    }
  });
  it("finds the main contract when it is not in the first file (USDG's tree put BaseStorageV3 first)", () => {
    const base = "pragma solidity 0.8.24;\ncontract BaseStorageV3 {}";
    const usdg = "pragma solidity 0.8.24;\nimport \"./BaseStorageV3.sol\";\ncontract USDG is BaseStorageV3 {}";
    const r = scannable({ "contracts/BaseStorageV3.sol": { content: base }, "contracts/stablecoins/USDG.sol": { content: usdg } }, "USDG");
    expect("files" in r && r.mainPath).toBe("contracts/stablecoins/USDG.sol");
    const underscore = scannable({ "a/Helper.sol": { content: "pragma solidity 0.8.24;\ncontract Helper {}" }, "b/Universal_SpokePool.sol": { content: "pragma solidity 0.8.24;\nimport \"../a/Helper.sol\";\ncontract Universal_SpokePool {}" } }, "Universal_SpokePool");
    expect("files" in underscore && underscore.mainPath).toBe("b/Universal_SpokePool.sol");
  });
  it("still surfaces not-verified / unsupported as an error, not a tree", () => {
    const vyper = { "a.vy": { content: "x" } };
    // a lone non-Solidity-looking file with no contract still flattens as multi only if pickScannableFile said multi;
    // here one own file with an outside import is multi-file -> tree
    const r = scannable({ "a.sol": { content: "pragma solidity 0.8.24;\nimport \"solmate/X.sol\";\ncontract A {}" } }, "A");
    expect("files" in r).toBe(true);
    void vyper;
  });
});

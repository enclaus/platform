// Shareable results of scans by address: none found and could not check get a link, an attack that worked never does.
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { SearchResult } from "@enclaus/kestrel";
import { AddressLookupError } from "../src/address-lookup.ts";
import { openFreeQuota } from "../src/free-quota.ts";
import { openScanResults, sharedResultOf } from "../src/scan-results.ts";
import { createScanService } from "../src/service.ts";

const PRICE = { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa" as Address, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address, domain: { name: "Global Dollar", version: "1" }, maxTimeoutSeconds: 120 };
const ADDRESS = "0x1111111111111111111111111111111111111111";
const SOURCE = "pragma solidity 0.8.24;\ncontract Coin { function mint(address to, uint256 amount) external {} }";
const coin = async () => ({ source: SOURCE, name: "Coin", compiler: "0.8.24" });

function makeServer(opts: { lookup: () => Promise<{ source: string; name: string; compiler: string }>; search?: () => Promise<SearchResult>; perIp?: number }) {
  const dir = mkdtempSync(path.join(tmpdir(), "enclaus-results-"));
  const perIp = openFreeQuota(path.join(dir, "ip.sqlite"), opts.perIp ?? 5);
  const total = openFreeQuota(path.join(dir, "total.sqlite"), 30);
  const results = openScanResults(path.join(dir, "results.sqlite"), { pageUrl: "https://enclaus.example/scan/" });
  const service = createScanService({
    price: PRICE,
    publicUrl: "https://kestrel.example",
    relayer: "0x00000000000000000000000000000000000000cc",
    now: () => 1_800_000_000n,
    addressScans: { perIp, total, lookup: opts.lookup },
    results,
    prepare: async (request) => ({ source: request.source, scenarioEth: "0", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
    settle: async () => { throw new Error("must not be called"); },
    search: opts.search ?? (async (): Promise<SearchResult> => ({ found: false, tried: 12, durationMs: 10, surface: [], summary: "No working exploit found." } as SearchResult)),
  });
  return { service, cleanup: () => { perIp.close(); total.close(); results.close(); rmSync(dir, { recursive: true, force: true }); } };
}

async function listen(service: Server) {
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const port = (service.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => service.close(() => resolve())) };
}

describe("shared scan results", () => {
  it("gives a none-found answer a link whose result anyone can read back", async () => {
    const { service, cleanup } = makeServer({ lookup: coin });
    const { url, close } = await listen(service);
    try {
      const body = await (await fetch(`${url}/v1/scan-address/${ADDRESS}`)).json();
      expect(body.shareId).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(body.shareUrl).toBe(`https://enclaus.example/scan/${body.shareId}`);
      const shared = await fetch(`${url}/v1/scan-result/${body.shareId}`);
      expect(shared.status).toBe(200);
      expect(await shared.json()).toMatchObject({ id: body.shareId, outcome: "none-found", address: ADDRESS, contractName: "Coin", compiler: "0.8.24", tried: 12 });
    } finally {
      await close();
      cleanup();
    }
  });

  it("never stores or links a scan where an attack worked", async () => {
    const { service, cleanup } = makeServer({ lookup: coin, search: async () => ({ found: true, exploitSource: "contract Exploit {}", tried: 2, durationMs: 10, surface: [] }) });
    const { url, close } = await listen(service);
    try {
      const body = await (await fetch(`${url}/v1/scan-address/${ADDRESS}`)).json();
      expect(body.found).toBe(true);
      expect(body.shareId).toBeUndefined();
      expect(body.shareUrl).toBeUndefined();
    } finally {
      await close();
      cleanup();
    }
  });

  it("links a could-not-check with its stage and advice, but not a quota refusal or an unreachable lookup", async () => {
    let lookups = 0;
    const { service, cleanup } = makeServer({
      perIp: 1,
      lookup: async () => {
        lookups++;
        if (lookups === 1) throw new AddressLookupError("this contract is not verified on Sourcify or Blockscout", "not-verified");
        throw new AddressLookupError("could not reach the verified-source lookup service; try again shortly", "fetch-failed");
      },
    });
    const { url, close } = await listen(service);
    try {
      const notVerified = await fetch(`${url}/v1/scan-address/${ADDRESS}`);
      expect(notVerified.status).toBe(422);
      const body = await notVerified.json();
      expect(body.shareId).toBeTruthy();
      expect(await (await fetch(`${url}/v1/scan-result/${body.shareId}`)).json()).toMatchObject({ outcome: "could-not-check", kind: "not-verified", step: "lookup" });
      const unreachable = await fetch(`${url}/v1/scan-address/${ADDRESS}`);
      expect(unreachable.status).toBe(503);
      expect((await unreachable.json()).shareId).toBeUndefined();
    } finally {
      await close();
      cleanup();
    }
  });

  it("answers 404 for an unknown or malformed id", async () => {
    const { service, cleanup } = makeServer({ lookup: coin });
    const { url, close } = await listen(service);
    try {
      expect((await fetch(`${url}/v1/scan-result/${"a".repeat(22)}`)).status).toBe(404);
      expect((await fetch(`${url}/v1/scan-result/../../etc`)).status).toBe(404);
    } finally {
      await close();
      cleanup();
    }
  });
});

describe("sharedResultOf", () => {
  it("shares only none-found with tries, and known could-not-check kinds", () => {
    expect(sharedResultOf(200, { found: true, tried: 3 }, ADDRESS)).toBeNull();
    expect(sharedResultOf(200, { found: false, tried: 0 }, ADDRESS)).toBeNull();
    expect(sharedResultOf(429, { error: "quota" }, ADDRESS)).toBeNull();
    expect(sharedResultOf(422, { error: "x", kind: "made-up" }, ADDRESS)).toBeNull();
    expect(sharedResultOf(504, { error: "time limit", kind: "timeout", step: "search", nextStep: "try later" }, ADDRESS)).toMatchObject({ outcome: "could-not-check", kind: "timeout" });
  });

  it("drops results past the retention", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enclaus-results-"));
    const results = openScanResults(path.join(dir, "r.sqlite"), { retentionDays: 90 });
    try {
      const old = results.save({ address: ADDRESS, outcome: "none-found", tried: 1 }, new Date(Date.now() - 91 * 86_400_000));
      const fresh = results.save({ address: ADDRESS, outcome: "none-found", tried: 1 });
      expect(results.get(old!)).toBeNull();
      expect(results.get(fresh!)).toMatchObject({ outcome: "none-found" });
    } finally {
      results.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

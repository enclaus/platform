// Daily usage counts: numbers only, kept in SQLite so a redeploy does not lose them.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { SearchResult } from "@enclaus/kestrel";
import { openFreeQuota } from "../src/free-quota.ts";
import { createScanService } from "../src/service.ts";
import { openUsageStats } from "../src/usage-stats.ts";

const PRICE = { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa" as Address, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address, domain: { name: "Global Dollar", version: "1" }, maxTimeoutSeconds: 120 };
const ADDRESS = "0x1111111111111111111111111111111111111111";
const SOURCE = "pragma solidity 0.8.24;\ncontract Coin { mapping(address => uint256) public balanceOf; }";

describe("usage stats", () => {
  it("adds up per day and event, and keeps the counts after the file is reopened", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enclaus-usage-"));
    const file = path.join(dir, "usage.sqlite");
    const first = openUsageStats(file);
    first.count("offer", "2026-12-09");
    first.count("offer", "2026-12-09");
    first.count("paid-scan", "2026-12-09");
    first.close();
    const again = openUsageStats(file);
    again.count("offer", "2026-12-09");
    const today = new Date().toISOString().slice(0, 10);
    again.count("address-scan", today);
    const rows = again.recent(10_000);
    expect(rows.find((row) => row.day === "2026-12-09" && row.event === "offer")?.n).toBe(3);
    expect(rows.find((row) => row.day === "2026-12-09" && row.event === "paid-scan")?.n).toBe(1);
    expect(again.recent(1).every((row) => row.day === today)).toBe(true);
    again.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts an address scan and its finding, and stores no address or code", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enclaus-usage-"));
    const file = path.join(dir, "usage.sqlite");
    const usage = openUsageStats(file);
    const perIp = openFreeQuota(path.join(dir, "ip.sqlite"), 3);
    const total = openFreeQuota(path.join(dir, "total.sqlite"), 30);
    const service = createScanService({
      price: PRICE,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => 1_800_000_000n,
      usage,
      log: () => {},
      addressScans: { perIp, total, lookup: async () => ({ source: SOURCE, name: "Coin", compiler: "0.8.24" }) },
      prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async () => { throw new Error("not paid"); },
      search: async (): Promise<SearchResult> => ({ found: true, exploitSource: "contract Exploit {}", tried: 2, durationMs: 10, surface: [] }),
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const port = (service.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/v1/scan-address/${ADDRESS}`);
    expect(response.status).toBe(200);
    await new Promise<void>((resolve) => service.close(() => resolve()));
    const counts = Object.fromEntries(usage.recent(10_000).map((row) => [row.event, row.n]));
    expect(counts).toEqual({ "address-scan": 1, found: 1 });
    usage.close(); perIp.close(); total.close();
    const bytes = readFileSync(file).toString("latin1").toLowerCase();
    expect(bytes).not.toContain(ADDRESS.slice(2));
    expect(bytes).not.toContain("contract coin");
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts scans tagged by a known integration (Aeon pack, Mortise) on top of the usual event, and ignores odd tags", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enclaus-usage-"));
    const usage = openUsageStats(path.join(dir, "usage.sqlite"));
    const perIp = openFreeQuota(path.join(dir, "ip.sqlite"), 10);
    const total = openFreeQuota(path.join(dir, "total.sqlite"), 30);
    const service = createScanService({
      price: PRICE,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => 1_800_000_000n,
      usage,
      log: () => {},
      addressScans: { perIp, total, lookup: async () => ({ source: SOURCE, name: "Coin", compiler: "0.8.24" }) },
      prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async () => { throw new Error("not paid"); },
      search: async (): Promise<SearchResult> => ({ found: false, tried: 2, durationMs: 10, surface: [] }),
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const port = (service.address() as { port: number }).port;
    const scan = (client?: string) => fetch(`http://127.0.0.1:${port}/v1/scan-address/${ADDRESS}`, { headers: client ? { "x-enclaus-client": client } : {} });
    expect((await scan("aeon-pack/0.2.0")).status).toBe(200);
    expect((await scan("aeon-pack/0.2.0")).status).toBe(200);
    expect((await scan()).status).toBe(200);
    expect((await scan("aeon-pack")).status).toBe(200);
    expect((await scan("someone-else/1.0")).status).toBe(200);
    expect((await scan("mortise/0.7.2")).status).toBe(200);
    await new Promise<void>((resolve) => service.close(() => resolve()));
    const counts = Object.fromEntries(usage.recent(10_000).map((row) => [row.event, row.n]));
    expect(counts).toEqual({ "address-scan": 6, "aeon-pack-scan": 2, "mortise-scan": 1 });
    usage.close(); perIp.close(); total.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves the daily counts (numbers only) at GET /v1/usage", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enclaus-usage-"));
    const file = path.join(dir, "usage.sqlite");
    const usage = openUsageStats(file);
    const today = new Date().toISOString().slice(0, 10);
    usage.count("address-scan", today);
    usage.count("address-scan", today);
    usage.count("partner-scan", today);
    usage.count("paid-scan", today);
    usage.count("found", today);
    const service = createScanService({
      price: PRICE,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      usage,
      log: () => {},
      settle: async () => { throw new Error("not paid"); },
      search: async (): Promise<SearchResult> => ({ found: false, exploitSource: null, tried: 0, durationMs: 0, surface: [] }),
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const port = (service.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/v1/usage?days=7`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { on: boolean; v: number; windowDays: number; totals: Record<string, number>; days: { day: string; counts: Record<string, number> }[] };
    await new Promise<void>((resolve) => service.close(() => resolve()));
    expect(body.on).toBe(true);
    expect(body.v).toBe(1);
    expect(body.windowDays).toBe(7);
    expect(body.totals["address-scan"]).toBe(2);
    expect(body.totals["partner-scan"]).toBe(1);
    expect(body.totals["paid-scan"]).toBe(1);
    expect(body.totals.found).toBe(1);
    const row = body.days.find((d) => d.day === today);
    expect(row?.counts["address-scan"]).toBe(2);
    usage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers { on: false } at GET /v1/usage when usage is not configured", async () => {
    const service = createScanService({
      price: PRICE,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      log: () => {},
      settle: async () => { throw new Error("not paid"); },
      search: async (): Promise<SearchResult> => ({ found: false, exploitSource: null, tried: 0, durationMs: 0, surface: [] }),
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const port = (service.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/v1/usage`);
    const body = (await response.json()) as { on: boolean };
    await new Promise<void>((resolve) => service.close(() => resolve()));
    expect(body.on).toBe(false);
  });
});

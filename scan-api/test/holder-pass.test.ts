// Holder pass and free scans: signatures, lifetimes, the UTC day, counting in SQLite, and the service's
// free path (holders scan free up to the daily limit; every failed check falls back to the payment offer).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openFreeQuota } from "../src/free-quota.ts";
import { HolderPassError, encodeHolderPass, endOfUtcDay, holderPassMessage, parseHolderPass, utcDay, verifyHolderPass } from "../src/holder-pass.ts";

const NOW = 1_800_000_000n; // 2027-01-15T08:00:00Z
const holder = privateKeyToAccount(generatePrivateKey());
const verify = (args: { address: `0x${string}`; message: string; signature: `0x${string}` }) => verifyMessage(args);

async function pass(overrides: Partial<{ until: bigint; signer: typeof holder }> = {}) {
  const until = overrides.until ?? endOfUtcDay(NOW);
  const signature = await (overrides.signer ?? holder).signMessage({ message: holderPassMessage(holder.address, until) });
  return encodeHolderPass({ wallet: holder.address, validUntil: until, signature });
}

describe("holder pass", () => {
  it("is valid until the end of the UTC day it was made", async () => {
    expect(endOfUtcDay(NOW)).toBe(1_800_057_600n);
    expect(utcDay(NOW)).toBe("2027-01-15");
    expect(holderPassMessage(holder.address, endOfUtcDay(NOW))).toBe(`Enclaus holder pass\nWallet: ${holder.address}\nValid until: 2027-01-16T00:00:00Z`);
    await expect(verifyHolderPass(parseHolderPass(await pass()), NOW, verify)).resolves.toBeUndefined();
  });

  it("refuses a wrong signer, an expired pass and one valid for too long", async () => {
    const stranger = privateKeyToAccount(generatePrivateKey());
    await expect(verifyHolderPass(parseHolderPass(await pass({ signer: stranger })), NOW, verify)).rejects.toThrow(/does not match/);
    await expect(verifyHolderPass(parseHolderPass(await pass({ until: NOW - 1n })), NOW, verify)).rejects.toThrow(/expired/);
    await expect(verifyHolderPass(parseHolderPass(await pass({ until: NOW + 3n * 86_400n })), NOW, verify)).rejects.toThrow(/too long/);
  });

  it("counts a failing chain check as not valid", async () => {
    await expect(verifyHolderPass(parseHolderPass(await pass()), NOW, async () => { throw new Error("rpc down"); })).rejects.toBeInstanceOf(HolderPassError);
  });

  it("refuses malformed headers", () => {
    for (const bad of ["", "abc", "0x12.1.0xab", `${holder.address}.soon.0x${"ab".repeat(65)}`, `${holder.address}.1.nothex`, `${holder.address}.1.0x${"ab".repeat(65)}.extra`]) {
      expect(() => parseHolderPass(bad)).toThrow(HolderPassError);
    }
  });
});

describe("free quota", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "free-quota-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("gives each wallet its own count per day and survives a reopen", () => {
    const file = path.join(dir, "quota.sqlite");
    const quota = openFreeQuota(file, 2);
    expect(quota.left(holder.address, "2027-01-15")).toBe(2);
    expect(quota.take(holder.address, "2027-01-15")).toBe(true);
    expect(quota.take(holder.address.toLowerCase(), "2027-01-15")).toBe(true); // the same wallet in any case
    expect(quota.take(holder.address, "2027-01-15")).toBe(false);
    quota.release(holder.address, "2027-01-15"); // given back: one is free again
    expect(quota.left(holder.address, "2027-01-15")).toBe(1);
    expect(quota.take(holder.address, "2027-01-15")).toBe(true);
    expect(quota.left(holder.address, "2027-01-15")).toBe(0);
    expect(quota.left(holder.address, "2027-01-16")).toBe(2); // a new UTC day
    expect(quota.left("0x00000000000000000000000000000000000000ee", "2027-01-15")).toBe(2); // another wallet
    quota.close();
    const reopened = openFreeQuota(file, 2);
    expect(reopened.left(holder.address, "2027-01-15")).toBe(0); // after a restart
    reopened.close();
  });

  it("gives nothing when free scans are off", () => {
    const quota = openFreeQuota(path.join(dir, "off.sqlite"), 0);
    expect(quota.take(holder.address, "2027-01-15")).toBe(false);
    quota.close();
  });
});

describe("free scans in the service", () => {
  let url = "";
  let close: () => Promise<void>;
  let holders = new Set<string>();
  let prepareFails = false;
  const settled: unknown[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), "free-svc-"));
  const quota = openFreeQuota(path.join(dir, "q.sqlite"), 2);
  const scenario = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";

  beforeAll(async () => {
    const { createScanService } = await import("../src/service.ts");
    const { PrepareError } = await import("../src/prepare.ts");
    const { USDG, USDG_DOMAIN } = await import("../src/x402.ts");
    const server = createScanService({
      price: { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa", asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 },
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      log: () => {},
      freeScans: { quota, minTokens: "1000", tokenSymbol: "TEST", isHolder: async (wallet) => holders.has(wallet.toLowerCase()), verify },
      prepare: async (request) => {
        if (prepareFails) throw new PrepareError("does-not-compile", "contract does not compile");
        return { source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] };
      },
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"ef".repeat(32)}`, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async () => ({ found: true, exploitSource: "contract Exploit {}", profile: null, tried: 2, durationMs: 5, surface: [] }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(async () => {
    await close();
    quota.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (headers: Record<string, string>) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ source: scenario }) });

  it("lists the free allowance for agents and a wallet's count", async () => {
    expect((await (await fetch(`${url}/v1`)).json()).freeScans).toMatchObject({ perDay: 2, minTokens: "1000", token: "TEST", resets: "00:00 UTC" });
    expect(await (await fetch(`${url}/v1/free/0x00000000000000000000000000000000000000ee`)).json()).toMatchObject({ on: true, perDay: 2, leftToday: 2 });
  });

  it("gives a holder free scans up to the daily limit, then the payment offer", async () => {
    holders = new Set([holder.address.toLowerCase()]);
    const first = await post({ "X-Holder-Pass": await pass() });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ found: true, payment: null, free: { wallet: holder.address, leftToday: 1, perDay: 2 } });
    expect((await post({ "X-Holder-Pass": await pass() })).status).toBe(200);
    const third = await post({ "X-Holder-Pass": await pass() });
    expect(third.status).toBe(402);
    expect((await third.json()).freeScan).toMatch(/no free scans left today/);
    expect(settled).toHaveLength(0);
  });

  it("sends a non-holder, a stranger's signature and an expired pass to the payment offer, with the reason", async () => {
    holders = new Set();
    expect((await (await post({ "X-Holder-Pass": await pass() })).json()).freeScan).toMatch(/fewer than 1000 TEST/);
    holders = new Set([holder.address.toLowerCase()]);
    const stranger = privateKeyToAccount(generatePrivateKey());
    expect((await (await post({ "X-Holder-Pass": await pass({ signer: stranger }) })).json()).freeScan).toMatch(/does not match/);
    expect((await (await post({ "X-Holder-Pass": await pass({ until: NOW - 1n }) })).json()).freeScan).toMatch(/expired/);
    expect(settled).toHaveLength(0);
  });

  it("does not use up a free scan when the contract cannot be scanned", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    holders = new Set([other.address.toLowerCase()]);
    const until = endOfUtcDay(NOW);
    const otherPass = encodeHolderPass({ wallet: other.address, validUntil: until, signature: await other.signMessage({ message: holderPassMessage(other.address, until) }) });
    prepareFails = true;
    const refused = await post({ "X-Holder-Pass": otherPass });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/no free scan was used/);
    prepareFails = false;
    expect(quota.left(other.address, utcDay(NOW))).toBe(2);
  });
});

describe("the SDK and the web page sign the same pass the scan API checks", () => {
  it("builds the same message and header (web)", async () => {
    const web = await import("../../web/lib/holder-pass.ts");
    const until = endOfUtcDay(NOW);
    expect(web.endOfUtcDay(NOW)).toBe(until);
    expect(web.holderPassMessage(holder.address, until)).toBe(holderPassMessage(holder.address, until));
    const signature = await holder.signMessage({ message: web.holderPassMessage(holder.address, until) });
    await expect(verifyHolderPass(parseHolderPass(web.encodeHolderPass(holder.address, until, signature)), NOW, verify)).resolves.toBeUndefined();
  });

  it("builds the same message and header (SDK)", async () => {
    const sdk = await import("../../packages/sdk/src/holder-pass.ts");
    const until = endOfUtcDay(NOW);
    expect(sdk.endOfUtcDay(NOW)).toBe(until);
    expect(sdk.holderPassMessage(holder.address, until)).toBe(holderPassMessage(holder.address, until));
    const signature = await holder.signMessage({ message: sdk.holderPassMessage(holder.address, until) });
    await expect(verifyHolderPass(parseHolderPass(sdk.encodeHolderPass(holder.address, until, signature)), NOW, verify)).resolves.toBeUndefined();
  });
});

// The SDK's paid scan against the real scan service (fake 1Click and chains): USDG by EIP-3009 and USDC
// from Base by NEAR Intents, the spending limit, and a payment that is still pending when the wait ends.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { SearchResult } from "@enclaus/kestrel";
import { type PaidScanDeps, PaidScanError, payScan, quoteScan, resumePaidScan } from "../../packages/sdk/src/paid-scan.ts";
import { DEFAULT_ORIGINS, type OneClickStatus, type OriginTransfer, USDG_ONECLICK, createNearIntents, openClaimStore } from "../src/near-intents.ts";
import { createScanService } from "../src/service.ts";
import { type Payment, type PriceConfig, USDG, USDG_DOMAIN } from "../src/x402.ts";

const treasury: Address = "0x00000000000000000000000000000000000000aa";
const price: PriceConfig = { amount: 100_000n, payTo: treasury, asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const source = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";

describe("SDK paid scan", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-near-"));
  const claims = openClaimStore(path.join(dir, "claims.sqlite"));
  const statusOf = new Map<string, OneClickStatus>();
  const originTx = new Map<string, OriginTransfer>();
  const settled: Payment[] = [];
  let deliverAfterTransfer = true;
  let deposit = 0;
  let scans = 0;
  let deps: PaidScanDeps;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const near = createNearIntents({
      origins: [DEFAULT_ORIGINS[0]!],
      destination: { network: "eip155:4663", asset: USDG, amount: "100000", recipient: treasury },
      destinationOneClickAsset: USDG_ONECLICK,
      tokenKey: Buffer.alloc(32, 3),
      tokenKeyId: "k1",
      claims,
      oneClick: {
        quote: async (body) => {
          const quoteRequest = { swapType: "EXACT_OUTPUT", recipient: body.recipient as string, destinationAsset: body.destinationAsset as string, amount: body.amount as string };
          if (body.dry) return { quote: { amountIn: "177000" }, quoteRequest };
          const depositAddress = `0x${(++deposit).toString(16).padStart(40, "d")}`;
          statusOf.set(depositAddress, { status: "PENDING_DEPOSIT", quoteResponse: { quoteRequest } });
          return { quote: { depositAddress, amountIn: "177000" }, quoteRequest };
        },
        status: async (depositAddress) => statusOf.get(depositAddress.toLowerCase()) ?? {},
      },
      readOrigin: async (_n, hash) => originTx.get(hash) ?? { state: "pending" },
      readDelivery: async (hash) => (hash === `0x${"de".repeat(32)}` ? 100_000n : 0n),
    });
    const server = createScanService({
      price,
      publicUrl: "http://placeholder",
      relayer: "0x00000000000000000000000000000000000000cc",
      near,
      nearWaitMs: 0,
      prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"ab".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async (): Promise<SearchResult> => {
        scans++;
        return { found: false, tried: 5, durationMs: 10, surface: [] } as unknown as SearchResult;
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
    // The service advertises its public URL as the resource; point it at the local server.
    const fetchImpl: typeof fetch = (input, init) => fetch(String(input).replace("http://placeholder", url), init);
    deps = {
      account: privateKeyToAccount(generatePrivateKey()),
      fetchImpl,
      scanUrl: "http://placeholder",
      sendTransfer: async (_pay, _asset, to, amount) => {
        const hash = `0x${(deposit + 0x100).toString(16).padStart(64, "0")}` as Hex;
        originTx.set(hash, { state: "final", from: deps.account.address, amount });
        if (deliverAfterTransfer) statusOf.set(to.toLowerCase(), { ...statusOf.get(to.toLowerCase()), status: "SUCCESS", swapDetails: { destinationChainTxHashes: [{ hash: `0x${"de".repeat(32)}` }] } });
        return hash;
      },
    };
  });
  afterAll(async () => {
    await close();
    claims.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("pays 0.10 USDG with an EIP-3009 signature", async () => {
    const quote = await quoteScan(deps, { source }, "usdg");
    expect(quote).toMatchObject({ amount: "100000", network: "eip155:4663", priceUsdg: "100000" });
    const outcome = await payScan(deps, quote, { maxAmount: 100_000n });
    expect(outcome.status).toBe("done");
    expect(settled.at(-1)?.authorization).toMatchObject({ from: deps.account.address, value: 100_000n });
    expect(settled.at(-1)?.authorization.to.toLowerCase()).toBe(treasury);
  });

  it("pays from Base: quote, one transfer, scan", async () => {
    const before = scans;
    const quote = await quoteScan(deps, { source }, "base");
    expect(quote).toMatchObject({ amount: "177000", network: "eip155:8453", label: "USDC on Base", priceUsdg: "100000" });
    expect(quote.depositBy).toBeTruthy();
    const outcome = await payScan(deps, quote, { maxAmount: 200_000n, waitMs: 0 });
    expect(outcome.status).toBe("done");
    if (outcome.status === "done") expect(outcome.payment).toMatchObject({ success: true, network: "eip155:8453", amount: "177000" });
    expect(scans).toBe(before + 1);
  });

  it("refuses a quote above the spending limit before sending anything", async () => {
    const quote = await quoteScan(deps, { source }, "base");
    const transfers = originTx.size;
    await expect(payScan(deps, quote, { maxAmount: 176_999n })).rejects.toBeInstanceOf(PaidScanError);
    expect(originTx.size).toBe(transfers);
  });

  it("hands back a resume value when delivery is slow, and finishes it later without paying again", async () => {
    deliverAfterTransfer = false;
    const before = scans;
    const quote = await quoteScan(deps, { source }, "base");
    const outcome = await payScan(deps, quote, { maxAmount: 200_000n, waitMs: 0 });
    expect(outcome.status).toBe("pending");
    if (outcome.status !== "pending") return;
    const transfers = originTx.size;
    const to = String(quote.entry.payTo).toLowerCase();
    statusOf.set(to, { ...statusOf.get(to), status: "SUCCESS", swapDetails: { destinationChainTxHashes: [{ hash: `0x${"de".repeat(32)}` }] } });
    const done = await resumePaidScan(deps, outcome.resume, 0);
    expect(done.status).toBe("done");
    expect(originTx.size).toBe(transfers);
    expect(scans).toBe(before + 1);
    deliverAfterTransfer = true;
  });
});

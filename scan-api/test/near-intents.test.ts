// Cross-chain payment (near-intents.ts) through the scan service, with a fake 1Click and fake chain
// readers: quote, pending, success, the token binding, replays, refunds, and an unscannable source
// that leaves the payment unclaimed.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Address, type Hex, encodeAbiParameters, keccak256, toHex } from "viem";
import type { SearchResult } from "@enclaus/kestrel";
import { PrepareError } from "@enclaus/kestrel";
import { transfersTo } from "../src/chain-readers.ts";
import { DEFAULT_ORIGINS, type OneClickStatus, type OriginTransfer, USDG_ONECLICK, canonicalJson, createNearIntents, openClaimStore } from "../src/near-intents.ts";
import { createScanService } from "../src/service.ts";
import { type PriceConfig, USDG, USDG_DOMAIN, encodeHeader } from "../src/x402.ts";

const treasury: Address = "0x00000000000000000000000000000000000000aa";
const price: PriceConfig = { amount: 100_000n, payTo: treasury, asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const BASE = DEFAULT_ORIGINS[0]!;
const decode = (header: string | null) => JSON.parse(Buffer.from(header!, "base64").toString("utf8"));
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

describe("near-intents scan payment", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "near-"));
  const claims = openClaimStore(path.join(dir, "claims.sqlite"));
  let clock = 1_800_000_000;
  let deposit = 0;
  let quoteRequests: Array<Record<string, unknown>> = [];
  // Per deposit address: what 1Click reports, and what the chains show.
  const statusOf = new Map<string, OneClickStatus>();
  const originTx = new Map<string, OriginTransfer>();
  const delivered = new Map<string, bigint>();
  let tamperQuote = false;
  let scans = 0;
  let unscannable = false;
  let url = "";
  let close: () => Promise<void>;

  const quoteRequestFor = (body: Record<string, unknown>) => ({ swapType: body.swapType as string, recipient: body.recipient as string, destinationAsset: body.destinationAsset as string, amount: tamperQuote ? "1" : (body.amount as string) });

  beforeAll(async () => {
    const near = createNearIntents({
      origins: [BASE],
      destination: { network: "eip155:4663", asset: USDG, amount: "100000", recipient: treasury },
      destinationOneClickAsset: USDG_ONECLICK,
      tokenKey: Buffer.alloc(32, 7),
      tokenKeyId: "k1",
      quotesPerHour: 5,
      now: () => clock,
      claims,
      oneClick: {
        quote: async (body) => {
          quoteRequests.push(body);
          if (body.dry) return { quote: { amountIn: "177300" }, quoteRequest: quoteRequestFor(body) };
          const depositAddress = `0x${(++deposit).toString(16).padStart(40, "d")}`;
          statusOf.set(depositAddress.toLowerCase(), { status: "PENDING_DEPOSIT", quoteResponse: { quoteRequest: quoteRequestFor(body) } });
          return { quote: { depositAddress, amountIn: "177300", minAmountIn: "175500" }, quoteRequest: quoteRequestFor(body) };
        },
        status: async (depositAddress) => statusOf.get(depositAddress.toLowerCase()) ?? {},
      },
      readOrigin: async (_network, hash) => originTx.get(hash) ?? { state: "pending" },
      readDelivery: async (hash) => delivered.get(hash) ?? 0n,
    });
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => BigInt(clock),
      near,
      nearWaitMs: 0,
      prepare: async (request) => {
        if (unscannable) throw new PrepareError("compile-failed", "the source does not compile");
        return { source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] };
      },
      settle: async () => {
        throw new Error("the USDG path must not run");
      },
      search: async (): Promise<SearchResult> => {
        scans++;
        return { found: false, tried: 7, durationMs: 100, surface: [] } as unknown as SearchResult;
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(async () => {
    await close();
    claims.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    tamperQuote = false;
    unscannable = false;
  });

  const source = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
  const post = (header?: string, ip = "1.1.1.1", body = source) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...(header ? { "PAYMENT-SIGNATURE": header } : {}) }, body: JSON.stringify({ source: body }) });

  async function offer() {
    const response = await post();
    expect(response.status).toBe(402);
    return (await response.json()).accepts as Array<Record<string, any>>;
  }
  async function quoted(ip?: string, body = source) {
    const unquotedEntry = (await offer()).find((a) => a.extra?.assetDeliveryMethod === "near-intents")!;
    const response = await post(encodeHeader({ x402Version: 2, resource: { url: "https://kestrel.example/v1/scan" }, accepted: unquotedEntry, payload: { type: "quote", refundTo: "0x00000000000000000000000000000000000000ee", slippageTolerance: 9999 } }), ip, body);
    return { response, body: await response.json() };
  }
  const transferHeader = (entry: Record<string, any>, hash: Hex) => encodeHeader({ x402Version: 2, resource: { url: "https://kestrel.example/v1/scan" }, accepted: entry, payload: { transactionId: hash } });
  function pay(entry: Record<string, any>, hash: Hex, amount = 177_300n) {
    originTx.set(hash, { state: "final", from: "0x00000000000000000000000000000000000000ee", amount });
  }
  function deliver(entry: Record<string, any>, hash: Hex, amount = 100_000n) {
    const delivery = tx(Number(BigInt(hash) + 1000n));
    delivered.set(delivery, amount);
    statusOf.set(entry.payTo.toLowerCase(), { ...statusOf.get(entry.payTo.toLowerCase()), status: "SUCCESS", swapDetails: { destinationChainTxHashes: [{ hash: delivery }] } });
  }

  it("offers USDC on Base next to USDG, with the destination terms and an unresolved payTo", async () => {
    const accepts = await offer();
    expect(accepts[0]).toMatchObject({ network: "eip155:4663", asset: USDG });
    expect(accepts[1]).toMatchObject({ network: "eip155:8453", asset: BASE.asset, payTo: "x402:unresolved", amount: "177300", extra: { assetTransferMethod: "transaction-proof", bindingMode: "instrument", assetDeliveryMethod: "near-intents", destination: { amount: "100000", recipient: treasury } } });
    const known = await (await fetch(`${url}/.well-known/x402`)).json();
    expect(known.resources[0].accepts).toHaveLength(2);
  });

  it("answers a quote payload with a quoted entry: deposit address, amount, deadline and token", async () => {
    quoteRequests = [];
    const { response, body } = await quoted();
    expect(response.status).toBe(402);
    const entry = body.accepts[0];
    expect(entry.payTo).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(entry).toMatchObject({ amount: "177300", extra: { operationToken: expect.stringMatching(/^k1\.\d+\./) } });
    expect(entry.extra.refundDeadline).toBe(new Date((clock + 300) * 1000).toISOString());
    const real = quoteRequests.find((q) => q.dry === false)!;
    // Destination terms are ours; the client only picks refundTo and slippage (clamped to 300 bps).
    expect(real).toMatchObject({ dry: false, swapType: "EXACT_OUTPUT", recipient: treasury, amount: "100000", destinationAsset: USDG_ONECLICK, slippageTolerance: 300 });
    expect(String(real.refundTo).toLowerCase()).toBe("0x00000000000000000000000000000000000000ee");
    expect(response.headers.get("payment-response")).toBeNull();
    expect(scans).toBe(0);
  });

  it("refuses a quote whose request does not pay our terms", async () => {
    tamperQuote = true;
    const { response, body } = await quoted();
    expect(response.status).toBe(402);
    expect(body.reason).toBe("invalid_exact_near_intents_quote_mismatch");
  });

  it("refuses a quote for a source that cannot be scanned, before any deposit address", async () => {
    const before = deposit;
    unscannable = true;
    const { response } = await quoted(undefined, `${source}\n// another source`);
    expect(response.status).toBe(400);
    expect(deposit).toBe(before);
  });

  it("pays and scans once: pending, then the delivery is seen, then a replay is refused", async () => {
    const entry = (await quoted()).body.accepts[0];
    const hash = tx(1);
    // Not mined yet: pending, nothing scanned.
    let response = await post(transferHeader(entry, hash));
    expect(response.status).toBe(402);
    expect(decode(response.headers.get("payment-response"))).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: hash });
    // Mined, 1Click still processing: still pending.
    pay(entry, hash);
    response = await post(transferHeader(entry, hash));
    expect(decode(response.headers.get("payment-response")).extra.status).toBe("PENDING_DEPOSIT");
    // 1Click says SUCCESS but the treasury has not received it on Robinhood Chain: still pending.
    statusOf.set(entry.payTo.toLowerCase(), { ...statusOf.get(entry.payTo.toLowerCase()), status: "SUCCESS", swapDetails: { destinationChainTxHashes: [{ hash: tx(5000) }] } });
    response = await post(transferHeader(entry, hash));
    expect(decode(response.headers.get("payment-response")).extra.status).toBe("DELIVERY_NOT_SEEN");
    expect(scans).toBe(0);
    // Delivered: the scan runs and the receipt names both legs.
    deliver(entry, hash);
    response = await post(transferHeader(entry, hash));
    expect(response.status).toBe(200);
    expect(decode(response.headers.get("payment-response"))).toMatchObject({ success: true, network: "eip155:8453", transaction: hash, amount: "177300", extra: { destinationNetwork: "eip155:4663", destinationAmount: "100000" } });
    expect(JSON.stringify(decode(response.headers.get("payment-response")))).not.toContain("k1.");
    expect(scans).toBe(1);
    // The same instrument again: refused.
    response = await post(transferHeader(entry, hash));
    expect(response.status).toBe(402);
    expect((await response.json()).reason).toBe("duplicate_settlement");
    expect(scans).toBe(1);
  });

  it("refuses a forged or altered quoted entry, a short transfer and an expired token", async () => {
    const entry = (await quoted("2.2.2.2")).body.accepts[0];
    const hash = tx(2);
    pay(entry, hash);
    deliver(entry, hash);
    const reasonOf = async (e: Record<string, any>, h = hash) => (await (await post(transferHeader(e, h), "2.2.2.2")).json()).reason;
    expect(await reasonOf({ ...entry, amount: "1" })).toBe("invalid_exact_transaction_proof_credential");
    expect(await reasonOf({ ...entry, payTo: "0x000000000000000000000000000000000000dEaD" })).toBe("invalid_exact_transaction_proof_credential");
    expect(await reasonOf({ ...entry, extra: { ...entry.extra, operationToken: `k1.${clock + 99999}.AAAA` } })).toBe("invalid_exact_transaction_proof_credential");
    const short = tx(3);
    pay(entry, short, 177_299n);
    expect(await reasonOf(entry, short)).toBe("invalid_exact_transaction_proof_insufficient_amount");
    const saved = clock;
    clock += 300 + 24 * 3600 + 1;
    expect(await reasonOf(entry)).toBe("invalid_exact_transaction_proof_credential");
    clock = saved;
    expect(scans).toBe(1);
  });

  it("an unscannable source leaves a delivered payment unclaimed, so it still pays for a good one", async () => {
    const entry = (await quoted("3.3.3.3")).body.accepts[0];
    const hash = tx(4);
    pay(entry, hash);
    deliver(entry, hash);
    unscannable = true;
    let response = await post(transferHeader(entry, hash), "3.3.3.3");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("your payment was not used");
    unscannable = false;
    response = await post(transferHeader(entry, hash), "3.3.3.3");
    expect(response.status).toBe(200);
    expect(scans).toBe(2);
  });

  it("reports a refund as a failed payment", async () => {
    const entry = (await quoted("4.4.4.4")).body.accepts[0];
    const hash = tx(6);
    pay(entry, hash);
    statusOf.set(entry.payTo.toLowerCase(), { ...statusOf.get(entry.payTo.toLowerCase()), status: "REFUNDED" });
    const body = await (await post(transferHeader(entry, hash), "4.4.4.4")).json();
    expect(body.reason).toBe("invalid_exact_near_intents_payment_failed");
  });

  it("limits quotes per client", async () => {
    let last;
    for (let i = 0; i < 6; i++) last = await quoted("9.9.9.9");
    expect(last!.body.error).toContain("too many quotes");
  });
});

describe("near-intents helpers", () => {
  it("canonical JSON sorts keys at every level", () => {
    expect(canonicalJson({ b: "1", a: { d: "x", c: "y" } })).toBe('{"a":{"c":"y","d":"x"},"b":"1"}');
  });

  it("sums ERC-20 transfers to one address in a receipt", () => {
    const topic = keccak256(toHex("Transfer(address,address,uint256)"));
    const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
    const log = (asset: Address, from: string, to: string, value: bigint) => ({ address: asset, topics: [topic, pad(from), pad(to)] as Hex[], data: encodeAbiParameters([{ type: "uint256" }], [value]) });
    const to = "0x00000000000000000000000000000000000000aa";
    const other = "0x00000000000000000000000000000000000000bb";
    const logs = [log(USDG, other, to, 60n), log(USDG, other, to, 40n), log(USDG, other, other, 999n), log(BASE.asset, other, to, 999n)];
    expect(transfersTo(logs, USDG, to)).toMatchObject({ amount: 100n });
    expect(transfersTo(logs, USDG, other).amount).toBe(999n);
  });
});

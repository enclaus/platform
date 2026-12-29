// Scan API tests: x402 parsing and verification with real EIP-712 signatures, and the service's
// order of work (bad requests and full queues are never charged; payment is settled before scanning).
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, type Hex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { createScanService } from "../src/service.ts";
import { CHAIN_ID, type Payment, PaymentError, type PriceConfig, USDG, USDG_DOMAIN, encodeHeader, parsePaymentHeader, verifyOffChain } from "../src/x402.ts";

const payTo: Address = "0x00000000000000000000000000000000000000aa";
const price: PriceConfig = { amount: 100_000n, payTo, asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const NOW = 1_800_000_000n;
const payer = privateKeyToAccount(generatePrivateKey());

async function signPayment(overrides: Partial<{ to: Address; value: bigint; validAfter: bigint; validBefore: bigint; signer: typeof payer }> = {}) {
  const signer = overrides.signer ?? payer;
  const authorization = {
    from: payer.address,
    to: overrides.to ?? payTo,
    value: overrides.value ?? 100_000n,
    validAfter: overrides.validAfter ?? NOW - 10n,
    validBefore: overrides.validBefore ?? NOW + 120n,
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await signer.signTypedData({
    domain: { ...USDG_DOMAIN, chainId: CHAIN_ID, verifyingContract: USDG },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  const header = encodeHeader({
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:4663" },
    payload: { signature, authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } },
  });
  return { header, authorization, signature };
}

describe("x402 verification", () => {
  it("accepts a correct payment", async () => {
    const { header } = await signPayment();
    await expect(verifyOffChain(parsePaymentHeader(header), price, NOW)).resolves.toBeUndefined();
  });

  it("refuses wrong recipient, too little, expired, not yet valid and a forged signature", async () => {
    const cases = [
      await signPayment({ to: "0x00000000000000000000000000000000000000bb" }),
      await signPayment({ value: 99_999n }),
      await signPayment({ validBefore: NOW + 2n }),
      await signPayment({ validAfter: NOW + 100n }),
      await signPayment({ signer: privateKeyToAccount(generatePrivateKey()) }),
    ];
    for (const { header } of cases) await expect(verifyOffChain(parsePaymentHeader(header), price, NOW)).rejects.toBeInstanceOf(PaymentError);
  });

  it("refuses headers that are not base64 JSON, other schemes and other networks", () => {
    expect(() => parsePaymentHeader("not base64 json")).toThrow(PaymentError);
    expect(() => parsePaymentHeader(encodeHeader({ x402Version: 2, accepted: { scheme: "upto", network: "eip155:4663" }, payload: {} }))).toThrow(/exact/);
    expect(() => parsePaymentHeader(encodeHeader({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} }))).toThrow(/eip155:4663/);
  });
});

describe("scan service", () => {
  const scenario = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
  const settled: Payment[] = [];
  const searched: SearchInput[] = [];
  let url = "";
  let close: () => Promise<void>;

  beforeAll(async () => {
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      // Stand-in for prepareScan (which compiles): passes the request through.
      prepare: async (request) => ({ source: request.source, scenarioEth: request.scenarioEth ?? "10", conditions: [request.condition ?? { template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"ab".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async (input): Promise<SearchResult> => {
        searched.push(input);
        return { found: true, exploitSource: "contract Exploit {}", profile: "address=self", tried: 3, durationMs: 1200, surface: [{ name: "mint", signature: "mint(address,uint256)", selector: "0x40c10f19", inputs: ["address", "uint256"], payable: false, contract: "Points" }] };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(() => close());

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("describes itself and its price for free", async () => {
    const info = await (await fetch(`${url}/v1`)).json();
    expect(info.price.amount).toBe("100000");
    const known = await (await fetch(`${url}/.well-known/x402`)).json();
    expect(known.resources[0].accepts[0]).toMatchObject({ scheme: "exact", network: "eip155:4663", amount: "100000", payTo, asset: USDG, extra: { name: "Global Dollar", version: "1" } });
  });

  it("serves /.well-known/x402.json in the seller-manifest shape, with the same offer", async () => {
    const response = await fetch(`${url}/.well-known/x402.json`);
    expect(response.status).toBe(200);
    const manifest = await response.json();
    // What MiraiFi's directory reads (fromManifest in miraifi/mirai server/x402/sellers.mjs): a top-level
    // Robinhood Chain network and payTo, and each resource's URL, method and a non-zero price.
    expect(manifest).toMatchObject({ x402Version: 2, network: "eip155:4663", payTo });
    expect(manifest.resources).toHaveLength(1);
    expect(manifest.resources[0]).toMatchObject({ resource: "https://kestrel.example/v1/scan", url: "https://kestrel.example/v1/scan", method: "POST", price: "$0.1" });
    const plain = await (await fetch(`${url}/.well-known/x402`)).json();
    expect(manifest.resources[0].accepts).toEqual(plain.resources[0].accepts);
  });

  it("refuses only what cannot be scanned at all, before asking for money", async () => {
    expect((await post({ source: "just some text" })).status).toBe(400);
    expect((await post({ code: "" })).status).toBe(400);
    expect(settled).toHaveLength(0);
  });

  it("answers a directory's unpaid probe (GET, or POST with no body or {}) with the 402 offer and never scans", async () => {
    const before = searched.length;
    const probes = [
      await fetch(`${url}/v1/scan`),
      await fetch(`${url}/v1/scan`, { method: "POST" }),
      await fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json" } }),
      await post({}),
    ];
    for (const response of probes) {
      expect(response.status).toBe(402);
      const required = JSON.parse(Buffer.from(response.headers.get("payment-required")!, "base64").toString());
      expect(required).toMatchObject({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:4663", amount: "100000", resource: "https://kestrel.example/v1/scan" }] });
      expect((await response.json()).x402Version).toBe(2);
    }
    expect(searched.length).toBe(before);
    expect(settled).toHaveLength(0);
  });

  it("keeps today's answers for other methods and bodies", async () => {
    expect((await fetch(`${url}/v1/scan`, { method: "PUT" })).status).toBe(405);
    expect((await fetch(`${url}/v1/scan`, { method: "POST", body: "source=x" })).status).toBe(415);
    expect((await fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" })).status).toBe(400);
    // A paying client that sends an empty body is not a probe: it is told what is wrong.
    expect((await post({}, { "payment-signature": "not-a-payment" })).status).toBe(400);
  });

  it("is forgiving: no Scenario, a malformed condition and another field name still get a 402 offer", async () => {
    expect((await post({ source: "contract Plain { function f() external {} }" })).status).toBe(402);
    expect((await post({ source: scenario, condition: { template: "role-taken", getter: "bad getter" } })).status).toBe(402);
    expect((await post({ code: scenario })).status).toBe(402);
    expect(settled).toHaveLength(0);
  });

  it("asks for payment with a 402 and the PAYMENT-REQUIRED header", async () => {
    const response = await post({ source: scenario });
    expect(response.status).toBe(402);
    const required = JSON.parse(Buffer.from(response.headers.get("payment-required")!, "base64").toString());
    expect(required.x402Version).toBe(2);
    expect(required.accepts[0].resource).toBe("https://kestrel.example/v1/scan");
    expect(settled).toHaveLength(0);
  });

  it("refuses an underpaying payment without settling it", async () => {
    const { header } = await signPayment({ value: 1n });
    const response = await post({ source: scenario }, { "PAYMENT-SIGNATURE": header });
    expect(response.status).toBe(402);
    expect((await response.json()).reason).toMatch(/value/);
    expect(settled).toHaveLength(0);
  });

  it("settles a good payment, then scans, and returns the result with PAYMENT-RESPONSE", async () => {
    const { header } = await signPayment();
    const response = await post({ source: scenario, scenarioEth: "5" }, { "PAYMENT-SIGNATURE": header });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ found: true, exploitSource: "contract Exploit {}", tried: 3, functionsSeen: ["Points.mint(address,uint256)"] });
    expect(body.summary).toContain("Exploitable");
    expect(JSON.parse(Buffer.from(response.headers.get("payment-response")!, "base64").toString())).toMatchObject({ success: true, network: "eip155:4663" });
    expect(settled).toHaveLength(1);
    expect(searched.at(-1)).toMatchObject({ scenarioEth: "5", conditions: [{ template: "funds-leave" }], maxCandidates: 40 });
  });

  it("accepts the v1 X-PAYMENT header too", async () => {
    const { header } = await signPayment();
    expect((await post({ source: scenario }, { "X-PAYMENT": header })).status).toBe(200);
  });
});

describe("holder discount", () => {
  let url = "";
  let close: () => Promise<void>;
  let holders = new Set<string>();
  const settled: Payment[] = [];

  beforeAll(async () => {
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      discount: { price: 80_000n, minTokens: "1000", tokenSymbol: "TEST", isHolder: async (wallet) => holders.has(wallet.toLowerCase()) },
      prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"cd".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async (): Promise<SearchResult> => ({ found: false, tried: 1, durationMs: 1, surface: [], reason: "none" }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(() => close());

  const scenario = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
  const post = (headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ source: scenario }) });
  const offered = async (headers: Record<string, string>) => (await (await post(headers)).json()).accepts[0].amount;

  it("offers the holder price only to a wallet that holds enough", async () => {
    holders = new Set([payer.address.toLowerCase()]);
    expect(await offered({})).toBe("100000");
    expect(await offered({ "X-Payer": payer.address })).toBe("80000");
    expect(await offered({ "X-Payer": "0x00000000000000000000000000000000000000ee" })).toBe("100000");
    expect((await (await fetch(`${url}/v1`)).json()).holderDiscount).toMatchObject({ amount: "80000", minTokens: "1000", token: "TEST" });
  });

  it("accepts the holder price from a holder and refuses it from anyone else", async () => {
    holders = new Set([payer.address.toLowerCase()]);
    const cheap = await signPayment({ value: 80_000n });
    expect((await post({ "PAYMENT-SIGNATURE": cheap.header })).status).toBe(200);
    holders = new Set();
    const cheapAgain = await signPayment({ value: 80_000n });
    const refused = await post({ "PAYMENT-SIGNATURE": cheapAgain.header, "X-Payer": payer.address });
    expect(refused.status).toBe(402);
    expect(settled).toHaveLength(1);
    const full = await signPayment();
    expect((await post({ "PAYMENT-SIGNATURE": full.header })).status).toBe(200);
  });
});

describe("several requests at once", () => {
  // An evaluation sends its tasks together: all of them must be scanned, at most `concurrent` at a time.
  it("queues paid scans instead of refusing them, and runs two side by side", async () => {
    let running = 0;
    let peak = 0;
    const lines: string[] = [];
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      concurrent: 2,
      maxWaiting: 10,
      log: (line) => lines.push(line),
      prepare: async (request) => ({ source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] }),
      settle: async (payment) => ({ success: true, transaction: `0x${"ef".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from }),
      search: async (): Promise<SearchResult> => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 50));
        running--;
        return { found: true, exploitSource: "contract Exploit {}", tried: 1, durationMs: 50, surface: [] };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const scenario = "pragma solidity 0.8.24;\ncontract Scenario { function target() external view returns (address) { return address(this); } }";
      const headers = await Promise.all(Array.from({ length: 6 }, () => signPayment()));
      const statuses = await Promise.all(headers.map(({ header }) =>
        fetch(`${base}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": header }, body: JSON.stringify({ source: scenario }) }).then((r) => r.status)));
      expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
      expect(peak).toBe(2);
      expect(lines).toHaveLength(6);
      expect(lines.join(" ")).not.toContain("Scenario");
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});

describe("scan setup that cannot be deployed", () => {
  async function run(searchFails: (source: string) => boolean) {
    const tried: string[] = [];
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      log: () => {},
      prepare: async (request) => ({
        source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: ["first"],
        fallbacks: [{ source: "ours", scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: ["fallback used"] }],
      }),
      settle: async (payment) => ({ success: true, transaction: `0x${"ef".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from }),
      search: async (input): Promise<SearchResult> => {
        tried.push(input.source);
        if (searchFails(input.source)) throw new Error("Execution reverted for an unknown reason.\nRequest Arguments: secret source");
        return { found: true, exploitSource: "contract Exploit {}", tried: 1, durationMs: 5, surface: [] };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { header } = await signPayment();
      const response = await fetch(`${base}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": header }, body: JSON.stringify({ source: "contract Scenario {}" }) });
      return { status: response.status, body: await response.json(), tried };
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  }

  it("tries the fallback setup after the caller's reverts", async () => {
    const { status, body, tried } = await run((source) => source !== "ours");
    expect(status).toBe(200);
    expect(tried).toEqual(["contract Scenario {}", "ours"]);
    expect(body).toMatchObject({ found: true, notes: ["fallback used"] });
  });

  it("still answers (not found, with the reason) when no setup can be deployed", async () => {
    const { status, body } = await run(() => true);
    expect(status).toBe(200);
    expect(body.found).toBe(false);
    expect(body.reason).toContain("could not be set up");
    expect(body.reason).not.toContain("secret source");
  });
});

describe("plain-words summary", () => {
  it("says what broke and which functions the exploit calls, or that nothing was found without calling it safe", async () => {
    const { summaryOf } = await import("../src/service.ts");
    const found = summaryOf({ found: true, tried: 3, exploitSource: "x", condition: { template: "role-taken", getter: "owner()" }, conditionsChecked: [], functionsUsed: ["Treasury.initialize(address)"], reason: null });
    expect(found).toContain("Exploitable");
    expect(found).toContain("an attacker becomes owner");
    expect(found).toContain("Treasury.initialize(address)");
    const none = summaryOf({ found: false, tried: 40, exploitSource: null, condition: null, conditionsChecked: [{ template: "funds-leave", asset: { kind: "eth" } }], functionsUsed: [], reason: "none" });
    expect(none).toContain("No working exploit found");
    expect(none).toContain("not an audit");
  });
});

describe("caller's setup finds nothing", () => {
  it("tries the API's own setup once and returns what it finds", async () => {
    const tried: string[] = [];
    const server = createScanService({
      price, publicUrl: "https://kestrel.example", relayer: "0x00000000000000000000000000000000000000cc", now: () => NOW, log: () => {},
      prepare: async (request) => ({
        source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [],
        fallbacks: [{ source: "wrapped", scenarioEth: "10", conditions: [], notes: [] }, { source: "ours", scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: ["own setup"], ownSetup: true }],
      }),
      settle: async (payment) => ({ success: true, transaction: `0x${"ef".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from }),
      search: async (input): Promise<SearchResult> => {
        tried.push(input.source);
        return input.source === "ours" ? { found: true, exploitSource: "x", tried: 1, durationMs: 1, surface: [] } : { found: false, tried: 40, durationMs: 1, surface: [], reason: "none" };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { header } = await signPayment();
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": header }, body: JSON.stringify({ source: "contract Scenario {}" }) });
      const body = await response.json();
      expect(tried).toEqual(["contract Scenario {}", "ours"]);
      expect(body).toMatchObject({ found: true, notes: ["own setup"] });
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});

describe("compile before the payment offer", () => {
  // A marketplace that pays over x402 counts a refusal after the payment is signed as a failed paid
  // call, so a contract that cannot be compiled must be refused before the 402 offer.
  const good = "pragma solidity 0.8.24;\ncontract Bank { function f() external {} }";
  const broken = "pragma solidity 0.8.24;\ncontract Broken { function f( external {} }";
  const settled: Payment[] = [];
  let compiles = 0;
  let url = "";
  let close: () => Promise<void>;

  beforeAll(async () => {
    const { PrepareError } = await import("@enclaus/kestrel");
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      log: () => {},
      prepare: async (request) => {
        compiles++;
        if (request.source.includes("Broken")) throw new PrepareError("does-not-compile", "the contract does not compile: ParserError");
        return { source: request.source, scenarioEth: "10", conditions: [{ template: "funds-leave", asset: { kind: "eth" } }], notes: [] };
      },
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"ab".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async (): Promise<SearchResult> => ({ found: false, exploitSource: null, profile: null, tried: 4, durationMs: 10, surface: [] }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(() => close());

  const post = (source: string, headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ source }) });

  it("answers 400 without a payment offer for a contract that does not compile", async () => {
    compiles = 0;
    const response = await post(broken);
    expect(response.status).toBe(400);
    expect(response.headers.get("payment-required")).toBeNull();
    const body = await response.json();
    expect(body.error).toMatch(/does not compile.*nothing was charged/);
    expect(body).toMatchObject({ kind: "does-not-compile", step: "compile" });
    expect(body.nextStep).toMatch(/Fix the compile error/);
    // Asked again: the remembered verdict answers with the same step, nothing is compiled twice.
    const again = await post(broken);
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ kind: "does-not-compile", step: "compile" });
    expect(compiles).toBe(1);
    expect(settled).toHaveLength(0);
  });

  it("sends the 402 offer for a contract that compiles, compiling it once for repeated asks", async () => {
    compiles = 0;
    expect((await post(good)).status).toBe(402);
    expect((await post(good)).status).toBe(402);
    expect(compiles).toBe(1);
  });

  it("still prepares the paid retry and settles before scanning", async () => {
    compiles = 0;
    const { header } = await signPayment();
    const response = await post(good, { "PAYMENT-SIGNATURE": header });
    expect(response.status).toBe(200);
    expect(compiles).toBe(1);
    expect(settled).toHaveLength(1);
  });
});

describe("logs on a contract that does not compile", () => {
  // The compiler's message quotes the caller's source; the log keeps a reason code only.
  it("logs the reason code, never the compiler message, before the offer and before payment", async () => {
    const { PrepareError } = await import("@enclaus/kestrel");
    const secret = "drainTreasurySecretPath";
    const lines: string[] = [];
    const server = createScanService({
      price,
      publicUrl: "https://kestrel.example",
      relayer: "0x00000000000000000000000000000000000000cc",
      now: () => NOW,
      log: (line) => lines.push(line),
      prepare: async () => {
        throw new PrepareError("does-not-compile", `the contract does not compile: Error (7576): Undeclared identifier.\n --> Target.sol:3:5:\n  |\n3 |     ${secret}(msg.sender);\n  |     ^^^^^^^^^^^^^^^^^^^^^^^`);
      },
      settle: async (payment) => ({ success: true, transaction: `0x${"ab".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from }),
      search: async (): Promise<SearchResult> => ({ found: false, exploitSource: null, profile: null, tried: 0, durationMs: 0, surface: [] }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (source: string, headers: Record<string, string> = {}) =>
      fetch(`${base}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ source }) });
    try {
      const offered = await post("pragma solidity 0.8.24;\ncontract A { function f() external {} }");
      expect(offered.status).toBe(400);
      // The caller still gets the full message, so they can fix their source.
      expect((await offered.json()).error).toContain(secret);
      const { header } = await signPayment();
      expect((await post("pragma solidity 0.8.24;\ncontract B { function f() external {} }", { "PAYMENT-SIGNATURE": header })).status).toBe(400);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line).not.toContain(secret);
        expect(line).not.toContain("Undeclared");
        expect(line).not.toContain("Target.sol");
      }
      expect(lines.some((line) => line.startsWith("refused before offer: reason=does-not-compile"))).toBe(true);
      expect(lines.some((line) => line.startsWith("refused before payment: reason=does-not-compile"))).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});

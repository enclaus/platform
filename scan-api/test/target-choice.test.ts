// Naming the contract to check in a paid scan (MiraiFi, 2026-12-28: a flattened file with several
// contracts got MiraiSeatFunder checked when they meant MiraiDailySplit). Uses the real prepareScan
// (forge), a stub search and a stub settlement.
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, type Hex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { createScanService, parseScanRequest } from "../src/service.ts";
import { CHAIN_ID, type Payment, type PriceConfig, USDG, USDG_DOMAIN, encodeHeader } from "../src/x402.ts";

const payTo: Address = "0x00000000000000000000000000000000000000aa";
const price: PriceConfig = { amount: 100_000n, payTo, asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const NOW = 1_800_000_000n;
const payer = privateKeyToAccount(generatePrivateKey());

async function paymentHeader(): Promise<string> {
  const authorization = { from: payer.address, to: payTo, value: 100_000n, validAfter: NOW - 10n, validBefore: NOW + 120n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const signature = await payer.signTypedData({
    domain: { ...USDG_DOMAIN, chainId: CHAIN_ID, verifyingContract: USDG },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  return encodeHeader({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:4663" }, payload: { signature, authorization: { ...authorization, value: "100000", validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } } });
}

// Two deployable contracts; Kestrel's own pick is SeatFunder (it takes a contract in its constructor).
const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
interface IToken { function transfer(address to, uint256 amount) external returns (bool); }
contract DailySplit {
    mapping(address => uint256) public shares;
    function join() external payable { shares[msg.sender] += msg.value; }
}
contract SeatFunder {
    DailySplit public split;
    constructor(DailySplit split_) { split = split_; }
    function fund() external payable {}
    function seat(uint256 n) external {}
}
`;

describe("paid scan: target choice", () => {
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
      log: () => {},
      settle: async (payment) => {
        settled.push(payment);
        return { success: true, transaction: `0x${"ab".repeat(32)}` as Hex, network: "eip155:4663", payer: payment.authorization.from };
      },
      search: async (input): Promise<SearchResult> => {
        searched.push(input);
        return { found: false, exploitSource: null, profile: null, tried: 2, durationMs: 5, surface: [] };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterAll(() => close());

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("reads target and its aliases, and refuses a name that is not an identifier", () => {
    expect(parseScanRequest({ source: SOURCE, target: " DailySplit " }).targetName).toBe("DailySplit");
    expect(parseScanRequest({ source: SOURCE, contractName: "SeatFunder" }).targetName).toBe("SeatFunder");
    expect(parseScanRequest({ source: SOURCE }).targetName).toBeUndefined();
    expect(() => parseScanRequest({ source: SOURCE, target: "Daily Split; drop" })).toThrow(/target must be/);
    expect(() => parseScanRequest({ source: SOURCE, target: 42 })).toThrow(/target must be/);
  });

  it("refuses an unknown target before any offer or payment, and lists the contracts it can deploy", { timeout: 120_000 }, async () => {
    const offer = await post({ source: SOURCE, target: "MiraiDailySplit" });
    expect(offer.status).toBe(400);
    expect(offer.headers.get("payment-required")).toBeNull();
    const body = await offer.json();
    expect(body.error).toMatch(/no contract named MiraiDailySplit/);
    expect(body.error).toMatch(/can deploy: DailySplit, SeatFunder/);
    expect(body.error).toMatch(/nothing was charged/);
    expect(body).toMatchObject({ kind: "unknown-target", step: "compile" });
    expect(body.nextStep).toMatch(/one of the names the message lists as target/);
    // Even with a signed payment, nothing is settled.
    const paid = await post({ source: SOURCE, target: "MiraiDailySplit" }, { "PAYMENT-SIGNATURE": await paymentHeader() });
    expect(paid.status).toBe(400);
    expect(settled).toHaveLength(0);
    // An interface is named but cannot be deployed: refused the same way.
    expect((await (await post({ source: SOURCE, target: "IToken" })).json()).error).toMatch(/interface or a library.*can deploy: DailySplit, SeatFunder/);
  });

  it("checks the named contract and says so", { timeout: 120_000 }, async () => {
    const response = await post({ source: SOURCE, target: "DailySplit" }, { "PAYMENT-SIGNATURE": await paymentHeader() });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.contractName).toBe("DailySplit");
    expect(body.notes.join(" ")).toContain("deployed DailySplit itself");
    expect(searched.at(-1)?.source).toMatch(/new DailySplit\(/);
    expect(settled).toHaveLength(1);
  });

  it("takes a mostly-comment source over HTTP (the body cap fits it) and offers the scan", { timeout: 120_000 }, async () => {
    const response = await post({ source: `/* ${"license and NatSpec ".repeat(12_000)} */\n${SOURCE}`, target: "DailySplit" });
    expect(response.status).toBe(402);
  });

  it("names the contract Kestrel picked when none was given", { timeout: 120_000 }, async () => {
    const response = await post({ source: SOURCE }, { "PAYMENT-SIGNATURE": await paymentHeader() });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.contractName).toBe("SeatFunder");
    expect(body.notes.join(" ")).toMatch(/other contracts the scan could deploy \(DailySplit\); Kestrel picked SeatFunder.*target field/);
  });
});

describe("size limit: comments do not count", () => {
  it("accepts a source that is mostly comments, and refuses too much code or too much raw text", () => {
    const comments = `/* ${"license and NatSpec ".repeat(10_000)} */\n`; // ~210,000 characters of comment
    expect(parseScanRequest({ source: comments + SOURCE }).source.length).toBeGreaterThan(200_000);
    const code = `contract Big {\n${"    uint256 public a0;\n".repeat(5_000)}}\n`; // ~110,000 characters of code
    expect(() => parseScanRequest({ source: code })).toThrow(/100,000 characters of code \(comments do not count\)/);
    const padded = `${"// x\n".repeat(90_000)}${SOURCE}`; // 450,000 characters as sent
    expect(() => parseScanRequest({ source: padded })).toThrow(/400,000 characters as sent/);
  });

  it("counts // inside a string as code", () => {
    const url = `contract U { string public u = "${"//".repeat(55_000)}"; }`;
    expect(() => parseScanRequest({ source: url })).toThrow(/characters of code/);
  });
});

describe("conditionInWords", () => {
  it("describes target-loses in words, not as an undefined rule", async () => {
    const { conditionInWords } = await import("../src/service.ts");
    expect(conditionInWords({ template: "target-loses", measure: { kind: "eth" } })).toBe("the contract loses ETH it held");
    expect(conditionInWords({ template: "target-loses", measure: { kind: "erc20", token: "0x00000000000000000000000000000000000000aa" } })).toBe("the contract loses tokens it held");
    expect(conditionInWords({ template: "target-loses", measure: { kind: "view", address: "0x00000000000000000000000000000000000000aa", signature: "liquidity()" } })).toBe("liquidity goes down");
    expect(conditionInWords({ template: "invariant", lhs: "a()", op: ">=", rhs: "b()" })).toBe("the rule a() >= b() breaks");
  });
});

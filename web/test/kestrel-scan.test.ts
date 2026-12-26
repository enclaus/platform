// Kestrel scan from the browser: the payment offer is read and checked before anything is signed, the signed
// authorisation matches what the scan API verifies, and results are read defensively.
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  AUTHORIZATION_TYPES,
  MAX_SCAN_PRICE,
  USDG,
  authorizationDomain,
  buildAuthorization,
  formatUsdg,
  parseOffer,
  parseScanResult,
  paymentHeader,
  paymentTransaction,
  refuseOffer,
  resultHeading,
} from "../lib/kestrel-scan.ts";

const PAY_TO = "0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9";
const b64 = (value: unknown) => btoa(JSON.stringify(value));
const accepted = (over: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: "eip155:4663",
  amount: "100000",
  maxAmountRequired: "100000",
  asset: USDG,
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: "Global Dollar", version: "1" },
  ...over,
});
const offerHeader = (over: Record<string, unknown> = {}) => b64({ x402Version: 2, accepts: [accepted(over)] });

describe("parseOffer and refuseOffer", () => {
  it("reads the scan price offer and accepts it", () => {
    const offer = parseOffer(offerHeader());
    expect(offer).not.toBeNull();
    expect(offer!.amount).toBe(100_000n);
    expect(offer!.domain).toEqual({ name: "Global Dollar", version: "1" });
    expect(refuseOffer(offer!)).toBeNull();
  });

  it("returns null for a missing, damaged or incomplete offer", () => {
    expect(parseOffer(null)).toBeNull();
    expect(parseOffer("not base64 json")).toBeNull();
    expect(parseOffer(b64({ accepts: [] }))).toBeNull();
    expect(parseOffer(offerHeader({ scheme: "upto" }))).toBeNull();
    expect(parseOffer(offerHeader({ payTo: "0x12" }))).toBeNull();
    expect(parseOffer(offerHeader({ amount: "0" }))).toBeNull();
    expect(parseOffer(offerHeader({ extra: {} }))).toBeNull();
  });

  it("refuses to sign another token, another network or a price above the cap", () => {
    expect(refuseOffer(parseOffer(offerHeader({ asset: "0x1111111111111111111111111111111111111111" }))!)).toMatch(/other than USDG/);
    expect(refuseOffer(parseOffer(offerHeader({ network: "eip155:1" }))!)).toMatch(/network/);
    expect(refuseOffer(parseOffer(offerHeader({ amount: String(MAX_SCAN_PRICE + 1n) }))!)).toMatch(/more than/);
    expect(refuseOffer(parseOffer(offerHeader({ amount: String(MAX_SCAN_PRICE) }))!)).toBeNull();
  });
});

describe("formatUsdg", () => {
  it("shows 6-decimal amounts as dollars", () => {
    expect(formatUsdg(100_000n)).toBe("0.10");
    expect(formatUsdg(250_000n)).toBe("0.25");
    expect(formatUsdg(1_000_000n)).toBe("1.00");
  });
});

describe("the signed payment", () => {
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const now = 1_800_000_000n;

  it("builds a two-minute authorisation to the payee for exactly the price, with a fresh nonce", () => {
    const offer = parseOffer(offerHeader())!;
    const a = buildAuthorization(offer, account.address, now);
    const b = buildAuthorization(offer, account.address, now);
    expect(a).toMatchObject({ from: account.address, to: PAY_TO, value: 100_000n, validAfter: now - 30n, validBefore: now + 120n });
    expect(a.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it("signs in a way the scan API's own check recovers to the payer, and the header echoes the offer", async () => {
    const offer = parseOffer(offerHeader())!;
    const authorization = buildAuthorization(offer, account.address, now);
    const signature = await account.signTypedData({ domain: authorizationDomain(offer), types: AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization", message: authorization });
    const recovered = await recoverTypedDataAddress({ domain: authorizationDomain(offer), types: AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization", message: authorization, signature });
    expect(recovered).toBe(account.address);

    const decoded = JSON.parse(atob(paymentHeader(offer, authorization, signature)));
    expect(decoded.x402Version).toBe(2);
    expect(decoded.accepted).toEqual(offer.accepted);
    expect(decoded.payload.signature).toBe(signature);
    expect(decoded.payload.authorization).toMatchObject({ from: account.address, to: PAY_TO, value: "100000", validAfter: String(now - 30n), validBefore: String(now + 120n) });
  });
});

describe("paymentTransaction", () => {
  it("reads the transaction hash and ignores anything else", () => {
    const tx = `0x${"ab".repeat(32)}`;
    expect(paymentTransaction(b64({ success: true, transaction: tx }))).toBe(tx);
    expect(paymentTransaction(b64({ transaction: "0x12" }))).toBeNull();
    expect(paymentTransaction("garbage")).toBeNull();
    expect(paymentTransaction(null)).toBeNull();
  });
});

describe("parseScanResult and resultHeading", () => {
  it("reads a found result", () => {
    const result = parseScanResult({ found: true, summary: "Found one.", exploitSource: "contract Exploit {}", tried: 3, durationMs: 4000, functionsSeen: ["Vault.withdraw()"], reason: null });
    expect(result).toMatchObject({ found: true, tried: 3, exploitSource: "contract Exploit {}" });
    expect(resultHeading(result!)).toBe("Kestrel found a working exploit");
  });

  it("calls an empty search 'No working exploit found' and a setup failure 'No result'", () => {
    expect(resultHeading(parseScanResult({ found: false, summary: "x", tried: 12 })!)).toBe("No working exploit found");
    expect(resultHeading(parseScanResult({ found: false, summary: "No result: it reverted", tried: 0, reason: "reverted" })!)).toBe("No result");
  });

  it("returns null for anything that is not a result and bounds the lists", () => {
    expect(parseScanResult(null)).toBeNull();
    expect(parseScanResult({ found: "yes", summary: "x" })).toBeNull();
    expect(parseScanResult({ found: false })).toBeNull();
    expect(parseScanResult({ found: false, summary: "x", functionsSeen: Array.from({ length: 80 }, (_, i) => `f${i}()`) })!.functionsSeen).toHaveLength(50);
  });
});

describe("scan by address answers", () => {
  it("reads a result, and sorts refusals by kind without trusting their shape", async () => {
    const { parseAddressScan, ADDRESS_RE } = await import("../lib/kestrel-scan");
    const ok = parseAddressScan(200, { found: false, summary: "No working exploit found.", tried: 40, contractName: "Vault", compiler: "0.8.24" });
    expect(ok).toMatchObject({ ok: true, contractName: "Vault", compiler: "0.8.24", result: { found: false, tried: 40 } });
    expect(parseAddressScan(200, { nothing: true })).toMatchObject({ ok: false, kind: "other" });
    expect(parseAddressScan(422, { error: "verified across 3 files", kind: "multi-file" })).toEqual({ ok: false, kind: "multi-file", text: "verified across 3 files" });
    expect(parseAddressScan(422, { error: "no verified source" })).toMatchObject({ kind: "not-verified" });
    expect(parseAddressScan(429, null)).toMatchObject({ kind: "limit", text: "The scan API answered 429." });
    expect(parseAddressScan(503, {})).toMatchObject({ kind: "busy" });
    // A could-not-check carries the stopped step and what to do next; unknown steps and junk are dropped.
    expect(parseAddressScan(422, { error: "could not set Coin up", kind: "setup-reverted", step: "setup", nextStep: "Paste it with a Scenario." })).toMatchObject({ ok: false, step: "setup", nextStep: "Paste it with a Scenario." });
    expect(parseAddressScan(422, { error: "x", step: "toString", nextStep: 5 })).not.toHaveProperty("step");
    expect(parseAddressScan(504, { error: "time limit reached", kind: "timeout", step: "search", nextStep: "Try again later." })).toMatchObject({ kind: "other", step: "search" });
    expect(ADDRESS_RE.test("0x1111111111111111111111111111111111111111")).toBe(true);
    expect(ADDRESS_RE.test("0x1111")).toBe(false);
  });
});

// Offline tests on a real response recorded from Bull's API (built, never sent):
// the genuine response must pass, and every way a compromised API could alter it must fail.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Address, type Hex, type TransactionReceipt, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi } from "viem";
import {
  AGREEMENT_ABI,
  BULL,
  BULL_AGREEMENTS,
  EscrowError,
  USDG,
  type AgreementRequest,
  amountUnits,
  attestTx,
  bullRequestBody,
  expectedTermsHash,
  refundTx,
  releaseTx,
  verifyBullAgreement,
  verifyAgreementCall,
  verifyCreatedAgreement,
  verifyRefund,
} from "../src/index.ts";

const recorded = JSON.parse(readFileSync(new URL("./recorded/create-50usdg.json", import.meta.url), "utf8"));
const request: AgreementRequest = {
  payer: "0x1111111111111111111111111111111111111111",
  payee: "0x2222222222222222222222222222222222222222",
  arbiter: "0x3333333333333333333333333333333333333333",
  amountUsdg: "50",
  commitment: "0x9c1e000000000000000000000000000000000000000000000000000000004b07",
  expiryHours: 72,
};
const created = decodeFunctionData({ abi: AGREEMENT_ABI, data: recorded.steps[1].transaction.data });
const [params, quote] = created.args as unknown as [Record<string, unknown> & { expiry: bigint; conditions: unknown[] }, { feeWei: bigint; expiry: bigint; sig: Hex }];
const options = { maxFeeWei: 10n ** 15n, now: params.expiry - 72n * 3600n };

const clone = () => JSON.parse(JSON.stringify(recorded));
const withCreate = (change: (p: Record<string, unknown>) => Record<string, unknown>, value?: bigint) => {
  const response = clone();
  const p = change({ ...params });
  response.steps[1].transaction.data = encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "createAgreement", args: [p as never, quote] });
  if (value !== undefined) response.steps[1].transaction.value = value.toString();
  return response;
};

describe("verifyBullAgreement", () => {
  it("accepts the genuine response and returns the two steps", () => {
    const prepared = verifyBullAgreement(recorded, request, options);
    expect(prepared.steps[0].to).toBe(USDG);
    expect(prepared.steps[1].to).toBe(BULL.agreement);
    expect(prepared.steps[1].value).toBe(quote.feeWei);
    expect(prepared.termsHash).toBe(expectedTermsHash(request.commitment));
  });

  it("rejects a different payee, asset, amount or terms hash", () => {
    const attacker: Address = "0x9999999999999999999999999999999999999999";
    for (const change of [
      (p: Record<string, unknown>) => ({ ...p, payee: attacker }),
      (p: Record<string, unknown>) => ({ ...p, asset: attacker }),
      (p: Record<string, unknown>) => ({ ...p, amount: 49_000_000n }),
      (p: Record<string, unknown>) => ({ ...p, termsHash: `0x${"00".repeat(32)}` }),
    ]) {
      expect(() => verifyBullAgreement(withCreate(change), request, options)).toThrow(EscrowError);
    }
  });

  it("rejects conditions other than exactly one attest by our arbiter", () => {
    const attestByOther = { kind: 1, target: "0x9999999999999999999999999999999999999999", data: "0x", value: 0n };
    const ours = { kind: 1, target: request.arbiter, data: "0x", value: 0n };
    expect(() => verifyBullAgreement(withCreate((p) => ({ ...p, conditions: [attestByOther] })), request, options)).toThrow(/condition/);
    expect(() => verifyBullAgreement(withCreate((p) => ({ ...p, conditions: [ours, ours] })), request, options)).toThrow(/exactly one/);
    expect(() => verifyBullAgreement(withCreate((p) => ({ ...p, conditions: [] })), request, options)).toThrow(/exactly one/);
  });

  it("rejects an expiry far from what we asked for", () => {
    expect(() => verifyBullAgreement(withCreate((p) => ({ ...p, expiry: (p.expiry as bigint) + 86_400n })), request, options)).toThrow(/expiry/);
  });

  it("rejects ETH that differs from the signed fee, and a fee above our limit", () => {
    expect(() => verifyBullAgreement(withCreate((p) => p, quote.feeWei + 1n), request, options)).toThrow(/fee/);
    expect(() => verifyBullAgreement(recorded, request, { ...options, maxFeeWei: quote.feeWei - 1n })).toThrow(/above our limit/);
  });

  it("rejects an approve to another spender, for another amount, or a wrong contract", () => {
    const erc20 = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);
    const badSpender = clone();
    badSpender.steps[0].transaction.data = encodeFunctionData({ abi: erc20, functionName: "approve", args: ["0x9999999999999999999999999999999999999999", 50_000_000n] });
    expect(() => verifyBullAgreement(badSpender, request, options)).toThrow(/spender/);

    const unlimited = clone();
    unlimited.steps[0].transaction.data = encodeFunctionData({ abi: erc20, functionName: "approve", args: [BULL.agreement, 2n ** 256n - 1n] });
    expect(() => verifyBullAgreement(unlimited, request, options)).toThrow(/amount/);

    const otherContract = clone();
    otherContract.steps[1].transaction.to = "0x9999999999999999999999999999999999999999";
    expect(() => verifyBullAgreement(otherContract, request, options)).toThrow(/agreement contract/);
  });
});

describe("requests and plain calls", () => {
  it("enforces the 50 USDG pilot cap and sane amounts", () => {
    expect(amountUnits("50")).toBe(50_000_000n);
    expect(() => amountUnits("50.000001")).toThrow(/cap/);
    expect(() => amountUnits("0")).toThrow(EscrowError);
    expect(() => amountUnits("1.1234567")).toThrow(EscrowError);
    expect(() => bullRequestBody({ ...request, expiryHours: 0 })).toThrow(/expiryHours/);
  });

  it("sends our commitment as the terms text Bull hashes", () => {
    expect(bullRequestBody(request).terms).toBe(`enclaus:${request.commitment}`);
  });

  it("encodes attest(id, 0), release(id) and refund(id) to the agreement contract", () => {
    for (const [tx, name, args] of [
      [attestTx(21n), "attest", [21n, 0n]],
      [releaseTx(21n), "release", [21n]],
      [refundTx(21n), "refund", [21n]],
    ] as const) {
      expect(tx.to).toBe(BULL.agreement);
      const decoded = decodeFunctionData({ abi: AGREEMENT_ABI, data: tx.data });
      expect(decoded.functionName).toBe(name);
      expect(decoded.args).toEqual(args);
    }
  });
});

describe("verifyCreatedAgreement", () => {
  const good = {
    id: 23n,
    payer: request.payer,
    payee: request.payee,
    asset: USDG,
    amount: 50_000_000n,
    expiry: 1_800_000_000n,
    termsHash: expectedTermsHash(request.commitment),
  };
  const expected = { payer: request.payer, payee: request.payee, amountUsdg: "50", commitment: request.commitment };

  it("accepts the matching agreement", () => {
    expect(() => verifyCreatedAgreement(good, expected)).not.toThrow();
  });

  it("rejects another payer, payee, asset, amount or terms hash", () => {
    const other = "0x9999999999999999999999999999999999999999";
    for (const changed of [{ payer: other }, { payee: other }, { asset: other }, { amount: 49_000_000n }, { termsHash: `0x${"00".repeat(32)}` }]) {
      expect(() => verifyCreatedAgreement({ ...good, ...changed } as typeof good, expected)).toThrow(EscrowError);
    }
  });
});

describe("verifyRefund", () => {
  const payer = "0x1111111111111111111111111111111111111111" as Address;
  const transfer = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const transferLog = (from: Address, to: Address, value: bigint) => ({
    address: USDG,
    topics: encodeEventTopics({ abi: transfer, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });
  const receipt = (logs: unknown[], status = "success") => ({ status, logs }) as unknown as TransactionReceipt;
  const tx = { to: BULL.agreement, input: refundTx(23n).data };

  it("accepts refund(id) on Bull that pays the amount back to the payer", () => {
    expect(() => verifyRefund(tx, receipt([transferLog(BULL.agreement, payer, 1_000_000n)]), { agreementId: 23n, payer, amountUsdg: "1" })).not.toThrow();
  });

  it("refuses another agreement, another call, a short amount, another payee or a revert", () => {
    const good = [transferLog(BULL.agreement, payer, 1_000_000n)];
    const expected = { agreementId: 23n, payer, amountUsdg: "1" };
    expect(() => verifyRefund({ to: BULL.agreement, input: refundTx(24n).data }, receipt(good), expected)).toThrow(EscrowError);
    expect(() => verifyRefund({ to: BULL.agreement, input: releaseTx(23n).data }, receipt(good), expected)).toThrow(/not refund/);
    expect(() => verifyRefund(tx, receipt([transferLog(BULL.agreement, payer, 999_999n)]), expected)).toThrow(/no USDG transfer/);
    expect(() => verifyRefund(tx, receipt([transferLog(BULL.agreement, BULL.agreement, 1_000_000n)]), expected)).toThrow(/no USDG transfer/);
    expect(() => verifyRefund(tx, receipt(good, "reverted"), expected)).toThrow(/reverted/);
    expect(() => verifyRefund({ to: USDG, input: tx.input }, receipt(good), expected)).toThrow(/not sent to Bull/);
  });
});

describe("Bull's earlier agreement contract", () => {
  // Bull moved to a new agreement contract on 2026-12-01; agreements made before stay on the old one.
  const OLD = "0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6" as const;
  it("sends release and refund to the contract the agreement lives on, and only to a known one", () => {
    expect(refundTx(7n, OLD).to).toBe(OLD);
    expect(releaseTx(7n).to).toBe(BULL.agreement);
    expect(BULL_AGREEMENTS).toContain(OLD);
    expect(() => refundTx(7n, "0x00000000000000000000000000000000000000aa")).toThrow(/not a Bull agreement contract/);
  });
});

// Security triage 2026-12-18: the event has no condition or expiry, so the call itself is checked.
describe("verifyAgreementCall", () => {
  const arbiter = request.arbiter;
  const createParams = (over: Record<string, unknown> = {}) => ({
    payee: request.payee,
    asset: USDG,
    amount: 50_000_000n,
    expiry: 1_800_000_000n,
    termsHash: expectedTermsHash(request.commitment),
    conditions: [{ kind: 1, target: arbiter, data: "0x" as Hex, value: 0n }],
    ...over,
  });
  const call = (over: Record<string, unknown> = {}) => ({
    to: BULL.agreement as Address,
    input: encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "createAgreement", args: [createParams(over) as never, quote] }),
  });
  const event = { id: 23n, payer: request.payer, payee: request.payee, asset: USDG, amount: 50_000_000n, expiry: 1_800_000_000n, termsHash: expectedTermsHash(request.commitment), contract: BULL.agreement as Address };
  const expected = { arbiter, minExpiry: 1_800_000_000n - 60n };

  it("accepts a direct createAgreement with one attest-by-our-arbiter condition and a long enough expiry", () => {
    expect(() => verifyAgreementCall(call(), event, expected)).not.toThrow();
  });

  it("refuses another attester, extra conditions or another condition kind", () => {
    const other = "0x9999999999999999999999999999999999999999";
    expect(() => verifyAgreementCall(call({ conditions: [{ kind: 1, target: other, data: "0x", value: 0n }] }), event, expected)).toThrow(/attest by our arbiter/);
    expect(() => verifyAgreementCall(call({ conditions: [{ kind: 1, target: arbiter, data: "0x", value: 0n }, { kind: 1, target: other, data: "0x", value: 0n }] }), event, expected)).toThrow(/exactly one/);
    expect(() => verifyAgreementCall(call({ conditions: [{ kind: 2, target: arbiter, data: "0x", value: 0n }] }), event, expected)).toThrow(/attest by our arbiter/);
    expect(() => verifyAgreementCall(call({ conditions: [] }), event, expected)).toThrow(/exactly one/);
  });

  it("refuses an expiry before the task's deadline", () => {
    const short = { ...event, expiry: 1_700_000_000n };
    expect(() => verifyAgreementCall(call({ expiry: 1_700_000_000n }), short, expected)).toThrow(/expires before/);
  });

  it("refuses a call through another contract, another function, or a call that differs from the event", () => {
    expect(() => verifyAgreementCall({ ...call(), to: "0x9999999999999999999999999999999999999999" }, event, expected)).toThrow(/straight to Bull/);
    expect(() => verifyAgreementCall({ ...call(), to: null }, event, expected)).toThrow(/straight to Bull/);
    expect(() => verifyAgreementCall({ to: BULL.agreement, input: releaseTx(23n).data }, event, expected)).toThrow(/not a createAgreement/);
    expect(() => verifyAgreementCall({ to: BULL.agreement, input: "0xdeadbeef" }, event, expected)).toThrow(/not a createAgreement/);
    expect(() => verifyAgreementCall(call({ amount: 1n }), event, expected)).toThrow(/differ/);
  });
});

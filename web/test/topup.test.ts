// Top-ups (lib/topup.ts) against a stubbed 1Click: the quote always pays and refunds the signed-in
// wallet, a quote that pays anyone else is refused, and status is only shown to the wallet it pays.
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOPUP_ORIGINS, USDG_ONECLICK, topupQuote, topupStatus } from "../lib/topup";

const me = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";
const deposit = "0xcd88a7E9e936AdbA32E8C5cad321dB847053DDf3";

function stub(answer: (url: string, body: Record<string, unknown> | null) => unknown) {
  const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    return new Response(JSON.stringify(answer(url, body)), { status: 200 });
  });
  return calls;
}
const echo = (body: Record<string, unknown>, change: Record<string, unknown> = {}) => ({
  quote: { depositAddress: deposit, amountIn: "5089000", timeEstimate: 36 },
  quoteRequest: { swapType: body.swapType, recipient: body.recipient, refundTo: body.refundTo, destinationAsset: body.destinationAsset, originAsset: body.originAsset, amount: body.amount, ...change },
});

afterEach(() => vi.unstubAllGlobals());

describe("top-up quote", () => {
  it("asks for exactly the USDG into the same wallet, refunds to it, and returns the deposit", async () => {
    const calls = stub((_url, body) => echo(body!));
    const quote = await topupQuote(me, "base", 5);
    expect(calls[0]!.body).toMatchObject({ dry: false, swapType: "EXACT_OUTPUT", amount: "5000000", recipient: me, refundTo: me, destinationAsset: USDG_ONECLICK, originAsset: TOPUP_ORIGINS.base.asset });
    expect(quote).toMatchObject({ chainId: 8453, usdc: TOPUP_ORIGINS.base.usdc, depositAddress: deposit, amountIn: "5089000", amountOut: "5000000" });
  });

  it("refuses a quote that pays another wallet, refunds elsewhere or is the wrong amount", async () => {
    for (const change of [{ recipient: other }, { refundTo: other }, { amount: "1" }, { destinationAsset: "nep141:x" }, { originAsset: TOPUP_ORIGINS.arbitrum.asset }]) {
      stub((_url, body) => echo(body!, change));
      await expect(topupQuote(me, "base", 5)).rejects.toThrow(/does not pay your own wallet/);
    }
  });

  it("keeps amounts between 0.5 USDG and the 50 USDG cap", async () => {
    const calls = stub((_url, body) => echo(body!));
    await expect(topupQuote(me, "base", 0.1)).rejects.toThrow(/between/);
    await expect(topupQuote(me, "base", 51)).rejects.toThrow(/between/);
    await expect(topupQuote(me, "base", Number.NaN)).rejects.toThrow(/between/);
    expect(calls).toHaveLength(0);
  });
});

describe("top-up status", () => {
  const status = (recipient: string) => ({ status: "SUCCESS", quoteResponse: { quoteRequest: { swapType: "EXACT_OUTPUT", recipient, refundTo: recipient, destinationAsset: USDG_ONECLICK } }, swapDetails: { destinationChainTxHashes: [{ hash: "0xabc" }], refundedAmount: "0" } });

  it("shows the wallet its own top-up", async () => {
    stub(() => status(me));
    expect(await topupStatus(me, deposit)).toMatchObject({ status: "SUCCESS", deliveredTx: "0xabc" });
  });

  it("hides a deposit address that pays someone else", async () => {
    stub(() => status(other));
    await expect(topupStatus(me, deposit)).rejects.toThrow(/no top-up to your wallet/);
    await expect(topupStatus(me, "not-an-address")).rejects.toThrow(/not a deposit address/);
  });
});

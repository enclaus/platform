// Top-ups from Base or Arbitrum: a requester short on USDG for a bounty swaps USDC there into USDG in
// their OWN wallet on Robinhood Chain, through NEAR Intents (1Click). Nothing here touches the escrow:
// the lock afterwards is the usual one. The recipient and refund address are always the signed-in
// wallet, set here on the server, so a quote can never pay anyone else.
import { type Address, getAddress, isAddress } from "viem";
import { optionalEnv } from "./env";

const ONECLICK = "https://1click.chaindefuser.com";
export const USDG_ONECLICK = "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near";
/** The most one top-up may deliver: the pilot's bounty cap. */
export const MAX_TOPUP_USDG = 50;

export const TOPUP_ORIGINS = {
  base: { chainId: 8453, name: "Base", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address, asset: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", rpc: "https://mainnet.base.org", explorer: "https://basescan.org" },
  arbitrum: { chainId: 42161, name: "Arbitrum", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" as Address, asset: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", rpc: "https://arb1.arbitrum.io/rpc", explorer: "https://arbiscan.io" },
} as const;
export type TopupOrigin = keyof typeof TOPUP_ORIGINS;

interface QuoteRequestEcho { recipient?: string; refundTo?: string; destinationAsset?: string; amount?: string; swapType?: string; originAsset?: string }

async function oneClick<T>(path: string, init?: RequestInit): Promise<T> {
  const jwt = optionalEnv("ONECLICK_JWT");
  const response = await fetch(`${ONECLICK}${path}`, { ...init, headers: { "content-type": "application/json", ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) }, signal: AbortSignal.timeout(15_000) });
  const body = (await response.json().catch(() => ({}))) as T & { message?: string };
  if (!response.ok) throw new TopupError(response.status === 400 ? 400 : 502, `NEAR Intents: ${String(body.message ?? response.status).slice(0, 160)}`);
  return body;
}

/** Top-ups are off until the Worker secret TOPUP_ENABLED is "1" (so the code can ship before the feature is announced). */
export const topupEnabled = () => optionalEnv("TOPUP_ENABLED") === "1";

export class TopupError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The echoed quote request pays exactly this wallet in USDG, refunds to it, and swaps from the named origin. */
function paysWallet(r: QuoteRequestEcho | undefined, wallet: Address, origin?: TopupOrigin, amount?: string): boolean {
  if (!r || r.swapType !== "EXACT_OUTPUT" || r.destinationAsset !== USDG_ONECLICK) return false;
  if (r.recipient?.toLowerCase() !== wallet.toLowerCase() || r.refundTo?.toLowerCase() !== wallet.toLowerCase()) return false;
  if (origin && r.originAsset !== TOPUP_ORIGINS[origin].asset) return false;
  return amount === undefined || r.amount === amount;
}

export async function topupQuote(wallet: Address, origin: TopupOrigin, amountUsdg: number) {
  if (!(amountUsdg >= 0.5 && amountUsdg <= MAX_TOPUP_USDG)) throw new TopupError(400, `top up between 0.5 and ${MAX_TOPUP_USDG} USDG`);
  const amount = String(Math.round(amountUsdg * 1e6));
  const from = TOPUP_ORIGINS[origin];
  const deadline = new Date(Date.now() + 10 * 60_000).toISOString();
  const answer = await oneClick<{ quote?: { depositAddress?: string; amountIn?: string; minAmountIn?: string; timeEstimate?: number; withdrawFee?: string }; quoteRequest?: QuoteRequestEcho }>("/v0/quote", {
    method: "POST",
    body: JSON.stringify({ dry: false, swapType: "EXACT_OUTPUT", slippageTolerance: 50, originAsset: from.asset, depositType: "ORIGIN_CHAIN", depositMode: "SIMPLE", destinationAsset: USDG_ONECLICK, amount, refundTo: wallet, refundType: "ORIGIN_CHAIN", recipient: wallet, recipientType: "DESTINATION_CHAIN", deadline }),
  });
  const q = answer.quote;
  if (!q?.depositAddress || !isAddress(q.depositAddress) || !q.amountIn || !/^[0-9]+$/.test(q.amountIn)) throw new TopupError(502, "NEAR Intents returned no usable quote");
  if (!paysWallet(answer.quoteRequest, wallet, origin, amount)) throw new TopupError(502, "the quote does not pay your own wallet; nothing was sent");
  return {
    origin,
    chainId: from.chainId,
    chainName: from.name,
    usdc: from.usdc,
    depositAddress: getAddress(q.depositAddress),
    amountIn: q.amountIn,
    amountOut: amount,
    timeEstimateSeconds: q.timeEstimate ?? null,
    depositBy: deadline,
    rpc: from.rpc,
    explorer: from.explorer,
  };
}

/** Where a top-up is. Only for a deposit address whose quote pays this wallet. */
export async function topupStatus(wallet: Address, depositAddress: string) {
  if (!isAddress(depositAddress)) throw new TopupError(400, "not a deposit address");
  const status = await oneClick<{ status?: string; quoteResponse?: { quoteRequest?: QuoteRequestEcho }; swapDetails?: { destinationChainTxHashes?: Array<{ hash?: string }>; refundedAmount?: string } }>(`/v0/status?depositAddress=${depositAddress}`);
  if (!paysWallet(status.quoteResponse?.quoteRequest, wallet)) throw new TopupError(404, "no top-up to your wallet at this address");
  return {
    status: status.status ?? "UNKNOWN",
    deliveredTx: status.swapDetails?.destinationChainTxHashes?.map((t) => t.hash).filter(Boolean)[0] ?? null,
    refunded: status.swapDetails?.refundedAmount ?? "0",
  };
}

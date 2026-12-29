// Paid Kestrel scans over x402, in two steps so a caller can show the price before money moves:
//   quote: asks the scan API for its offer. For USDG on Robinhood Chain that is the price; for USDC on
//          Base or Arbitrum (x402 near-intents scheme) it is a real NEAR Intents quote with a single-use
//          deposit address, valid for about 5 minutes.
//   pay:   USDG: signs an EIP-3009 authorization (the scan API submits it and pays the gas).
//          Base/Arbitrum: one plain USDC transfer to the deposit address from this wallet (needs a little
//          ETH on that chain for gas), then retries until NEAR Intents has delivered the USDG to Enclaus.
// The spending limit is checked against the quoted amount, never the indicative one.
import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  http,
  isHex,
  toHex,
} from "viem";
import { arbitrum, base } from "viem/chains";

export type PayWith = "usdg" | "base" | "arbitrum";

const NETWORK: Record<PayWith, string> = { usdg: "eip155:4663", base: "eip155:8453", arbitrum: "eip155:42161" };
const DEFAULT_ORIGIN_RPC: Record<"base" | "arbitrum", string> = { base: "https://base-rpc.publicnode.com", arbitrum: "https://arbitrum-one-rpc.publicnode.com" };

export interface ScanInput {
  source: string;
  scenarioEth?: string;
  condition?: unknown;
  /** The contract to check when the source holds several (a flattened file). Without it Kestrel picks one; the result's contractName says which. An unknown name is refused before any payment, with the names it can deploy. */
  target?: string;
}

/** What paying will cost, before anything is signed or sent. Keep it (and any resume value) until the scan is back. */
export interface ScanQuote {
  pay: PayWith;
  input: ScanInput;
  /** The paid resource's URL (the scan endpoint). */
  resource: string;
  /** The accepts[] entry being paid (for cross-chain: the quoted entry, with its deposit address). */
  entry: Record<string, any>;
  /** Atomic units of `asset` this wallet sends: 6 decimals for both USDG and USDC. */
  amount: string;
  asset: Address;
  network: string;
  label: string;
  /** What Enclaus receives, in atomic USDG. */
  priceUsdg: string;
  /** Cross-chain only: a deposit after this is refunded by NEAR Intents, not swapped. */
  depositBy?: string;
}

export type PaidScanOutcome =
  | { status: "done"; result: Record<string, unknown>; payment: Record<string, unknown> }
  /** Paid, but NEAR Intents had not delivered yet: call resumePaidScan with this later (do not pay again). */
  | { status: "pending"; resume: { quote: ScanQuote; transactionId: Hex }; payment: Record<string, unknown> };

export interface PaidScanDeps {
  account: PrivateKeyAccount;
  fetchImpl: typeof fetch;
  scanUrl: string;
  originRpcUrls?: Partial<Record<"base" | "arbitrum", string>>;
  /** Test seam: sends the USDC transfer on the origin chain and returns its hash once mined. */
  sendTransfer?: (pay: "base" | "arbitrum", asset: Address, to: Address, amount: bigint) => Promise<Hex>;
}

export class PaidScanError extends Error {
  status: number;
  reason?: string;
  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

const decodeHeader = (value: string | null) => (value ? JSON.parse(Buffer.from(value, "base64").toString("utf8")) : null);
const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function post(deps: PaidScanDeps, input: ScanInput, payment?: unknown) {
  const response = await deps.fetchImpl(`${deps.scanUrl}/v1/scan`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(payment ? { "payment-signature": encodeHeader(payment) } : {}) },
    body: JSON.stringify(input),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  return { response, body };
}

export async function quoteScan(deps: PaidScanDeps, input: ScanInput, pay: PayWith): Promise<ScanQuote> {
  const { response, body } = await post(deps, input);
  if (response.status !== 402) throw new PaidScanError(response.status, String(body.error ?? `the scan API answered ${response.status} instead of a payment offer`));
  const accepts = (body.accepts ?? []) as Array<Record<string, any>>;
  const resource = body.resource?.url as string;
  const usdg = accepts.find((a) => a.network === NETWORK.usdg && !a.extra?.assetDeliveryMethod);
  if (!usdg) throw new PaidScanError(402, "the scan API offered no USDG price");
  if (pay === "usdg") {
    return { pay, input, resource, entry: usdg, amount: String(usdg.amount), asset: getAddress(usdg.asset), network: usdg.network, label: "USDG on Robinhood Chain", priceUsdg: String(usdg.amount) };
  }
  const unquoted = accepts.find((a) => a.network === NETWORK[pay] && a.extra?.assetDeliveryMethod === "near-intents");
  if (!unquoted) throw new PaidScanError(402, `the scan API does not offer payment from ${pay} right now`);
  const quoted = await post(deps, input, { x402Version: 2, resource: { url: resource }, accepted: unquoted, payload: { type: "quote", refundTo: deps.account.address } });
  const entry = (quoted.body.accepts ?? []).find((a: Record<string, any>) => a.extra?.operationToken);
  if (quoted.response.status !== 402 || !entry) throw new PaidScanError(quoted.response.status, String(quoted.body.error ?? "no quote came back"), quoted.body.reason);
  // The destination must be Enclaus's own USDG price; a quoted entry that pays anything else is refused.
  if (entry.extra.destination?.amount !== usdg.amount || String(entry.extra.destination?.recipient).toLowerCase() !== String(usdg.payTo).toLowerCase()) {
    throw new PaidScanError(402, "the quote does not pay the scan price to the scan API's own address");
  }
  return { pay, input, resource, entry, amount: String(entry.amount), asset: getAddress(entry.asset), network: entry.network, label: String(entry.extra.label ?? pay), priceUsdg: String(usdg.amount), depositBy: entry.extra.refundDeadline };
}

/** Pays the quote (after checking it against maxAmount, atomic units) and waits up to waitMs for the scan. */
export async function payScan(deps: PaidScanDeps, quote: ScanQuote, options: { maxAmount: bigint; waitMs?: number }): Promise<PaidScanOutcome> {
  if (BigInt(quote.amount) > options.maxAmount) throw new PaidScanError(402, `the price is ${quote.amount} units of ${quote.label}, above your limit of ${options.maxAmount}`);
  if (quote.pay === "usdg") return payUsdg(deps, quote);
  if (quote.depositBy && Date.parse(quote.depositBy) - Date.now() < 30_000) throw new PaidScanError(402, "this quote is about to expire: ask for a new one");
  const payTo = getAddress(quote.entry.payTo);
  const transactionId = await (deps.sendTransfer ?? sendOriginTransfer(deps))(quote.pay, quote.asset, payTo, BigInt(quote.amount));
  return resumePaidScan(deps, { quote, transactionId }, options.waitMs);
}

/** Presents a cross-chain payment again until the scan comes back (or waitMs passes: pending again). */
export async function resumePaidScan(deps: PaidScanDeps, resume: { quote: ScanQuote; transactionId: Hex }, waitMs = 180_000): Promise<PaidScanOutcome> {
  const { quote, transactionId } = resume;
  const payload = { x402Version: 2, resource: { url: quote.resource }, accepted: quote.entry, payload: { transactionId } };
  const until = Date.now() + waitMs;
  for (;;) {
    const { response, body } = await post(deps, quote.input, payload);
    const receipt = decodeHeader(response.headers.get("payment-response")) ?? body.payment ?? {};
    if (response.status === 200) return { status: "done", result: body, payment: receipt };
    if (response.status !== 402 || body.reason !== "settlement_pending") throw new PaidScanError(response.status, String(body.error ?? `the scan API answered ${response.status}`), body.reason);
    if (Date.now() + 10_000 > until) return { status: "pending", resume, payment: receipt };
    await sleep(10_000);
  }
}

async function payUsdg(deps: PaidScanDeps, quote: ScanQuote): Promise<PaidScanOutcome> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const authorization = {
    from: deps.account.address,
    to: getAddress(quote.entry.payTo),
    value: BigInt(quote.amount),
    validAfter: now - 10n,
    validBefore: now + BigInt(Math.min(Number(quote.entry.maxTimeoutSeconds ?? 120), 300)),
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await deps.account.signTypedData({
    domain: { name: quote.entry.extra.name, version: quote.entry.extra.version, chainId: 4663, verifyingContract: quote.asset },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  const { response, body } = await post(deps, quote.input, {
    x402Version: 2,
    accepted: { scheme: "exact", network: quote.network },
    payload: { signature, authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } },
  });
  if (response.status !== 200) throw new PaidScanError(response.status, String(body.error ?? `the scan API answered ${response.status}`), body.reason);
  return { status: "done", result: body, payment: decodeHeader(response.headers.get("payment-response")) ?? body.payment ?? {} };
}

function sendOriginTransfer(deps: PaidScanDeps) {
  return async (pay: "base" | "arbitrum", asset: Address, to: Address, amount: bigint): Promise<Hex> => {
    const chain = pay === "base" ? base : arbitrum;
    const transport = http(deps.originRpcUrls?.[pay] ?? DEFAULT_ORIGIN_RPC[pay]);
    const publicClient = createPublicClient({ chain, transport });
    const balance = await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [deps.account.address] });
    if (balance < amount) throw new PaidScanError(402, `this wallet holds ${balance} units of USDC on ${pay}, the quote needs ${amount}`);
    const wallet = createWalletClient({ chain, transport, account: deps.account });
    const hash = await wallet.writeContract({ address: asset, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success" || !isHex(hash)) throw new PaidScanError(500, `the USDC transfer on ${pay} failed (${hash})`);
    return hash;
  };
}

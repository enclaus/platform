// x402 "exact" payments from another chain, delivered by NEAR Intents (1Click) as USDG on Robinhood Chain.
// Spec: x402-foundation/x402 specs/schemes/exact/scheme_exact_nearintents.md (transaction-proof, instrument mode).
//
// This server is its own facilitator. Flow:
//   1. The 402 lists one unquoted entry per origin (USDC on Base, USDC on Arbitrum) next to the USDG entry.
//   2. The client sends a quote payload ({ type: "quote", refundTo }). We ask 1Click for a real quote
//      (EXACT_OUTPUT: the treasury gets exactly the price in USDG) and answer with a second 402 whose quoted
//      entry carries the single-use deposit address, the amount to deposit and an operationToken (HMAC).
//   3. The client makes one plain transfer to the deposit address and retries with its transaction id.
//   4. Before the scan runs we check, in order: the token (binds address, amount, resource, destination,
//      expiry); the origin transaction on its own chain (a transfer of at least the amount, final);
//      1Click's status (SUCCESS, and its quote request matches our destination terms); and, on Robinhood
//      Chain itself, that the treasury received the USDG in the delivery transaction. Only then is the
//      instrument claimed (one row in SQLite) and the scan run.
// Deviations from the spec, on purpose: the quote's ed25519 signature is not checked (we read the quote
// back from 1Click's status and check the delivery on chain instead), and the facilitator is in process.
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type Address, type Hex, getAddress, isAddress, isHex } from "viem";
import { PaymentError } from "./x402.ts";

export const DELIVERY_METHOD = "near-intents";
const TOKEN_DOMAIN = "x402:exact:near-intents:operation-token:1";
/** The token stays presentable this long after the refund deadline (spec: at least 24 hours). */
const TOKEN_GRACE_SECONDS = 24 * 3600;

export interface Origin {
  /** CAIP-2, e.g. eip155:8453. */
  network: string;
  /** The token the client pays with on that chain. */
  asset: Address;
  /** The same token's 1Click asset id. */
  oneClickAsset: string;
  label: string;
}

export interface Destination {
  network: string;
  asset: Address;
  /** Exact atomic units the recipient receives. */
  amount: string;
  recipient: Address;
}

/** The unquoted (first 402) or quoted (second 402) entry. */
export interface NearEntry {
  scheme: "exact";
  network: string;
  amount: string;
  asset: Address;
  payTo: string;
  maxTimeoutSeconds: number;
  resource: string;
  description: string;
  mimeType: string;
  extra: {
    assetTransferMethod: "transaction-proof";
    bindingMode: "instrument";
    assetDeliveryMethod: typeof DELIVERY_METHOD;
    paymentFlow: "upfront";
    destination: Destination;
    label: string;
    refundDeadline?: string;
    operationToken?: string;
  };
}

export interface OneClickQuote {
  quote?: { depositAddress?: string; amountIn?: string; minAmountIn?: string; timeEstimate?: number; depositMemo?: string };
  quoteRequest?: { recipient?: string; destinationAsset?: string; amount?: string; swapType?: string };
}
export interface OneClickStatus {
  status?: string;
  quoteResponse?: OneClickQuote;
  swapDetails?: { originChainTxHashes?: Array<{ hash?: string }>; destinationChainTxHashes?: Array<{ hash?: string }> };
}
export interface OneClickApi {
  quote(body: Record<string, unknown>): Promise<OneClickQuote>;
  status(depositAddress: string): Promise<OneClickStatus>;
  /** Optional nudge so 1Click notices the deposit sooner. */
  submit?(txHash: string, depositAddress: string): Promise<void>;
}

export type OriginTransfer =
  | { state: "final"; from: Address; amount: bigint }
  | { state: "pending" }
  | { state: "missing" }
  | { state: "failed" };
/** Reads the origin chain: the transfer of `asset` to `to` in `txHash`, summed. */
export type OriginReader = (network: string, txHash: Hex, asset: Address, to: Address) => Promise<OriginTransfer>;
/** Reads Robinhood Chain: atomic units of `asset` sent to `recipient` in `txHash` (0 when none or reverted). */
export type DeliveryReader = (txHash: Hex, asset: Address, recipient: Address) => Promise<bigint>;

export interface NearIntentsConfig {
  origins: Origin[];
  destination: Destination;
  /** 1Click asset id of the destination asset. */
  destinationOneClickAsset: string;
  /** HMAC key for operation tokens (32+ bytes), and its id. A key must be kept while its tokens live. */
  tokenKey: Buffer;
  tokenKeyId: string;
  oneClick: OneClickApi;
  readOrigin: OriginReader;
  readDelivery: DeliveryReader;
  claims: ClaimStore;
  /** Deposit window asked of 1Click, seconds (default 300). */
  maxTimeoutSeconds?: number;
  /** Basis points: range and default for the client's slippageTolerance. */
  slippage?: { min: number; max: number; default: number };
  /** Quote payloads per client per hour (each allocates a live deposit address). Default 20. */
  quotesPerHour?: number;
  now?: () => number;
}

export type NearSettle =
  | { kind: "pending"; receipt: Record<string, unknown> }
  | { kind: "ready"; receipt: Record<string, unknown>; claim: () => boolean };

/** RFC 8785 for what the binding holds (strings and objects of strings). */
export function canonicalJson(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error("canonicalJson: only strings and objects are expected in a binding");
}

export interface ClaimStore {
  /** Inserts the consumption key; false if it was already there. */
  claim(key: string, expiry: number): boolean;
  close(): void;
}

export function openClaimStore(file: string): ClaimStore {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS near_claims (key TEXT PRIMARY KEY, expiry INTEGER NOT NULL, claimed_at INTEGER NOT NULL)");
  // A key must outlive its token (plus skew); after that the token itself is refused.
  db.prepare("DELETE FROM near_claims WHERE expiry < ?").run(Math.floor(Date.now() / 1000) - 3600);
  const insert = db.prepare("INSERT INTO near_claims (key, expiry, claimed_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING");
  return {
    claim: (key, expiry) => Number(insert.run(key, expiry, Math.floor(Date.now() / 1000)).changes) === 1,
    close: () => db.close(),
  };
}

const PENDING = new Set(["KNOWN_DEPOSIT_TX", "PENDING_DEPOSIT", "PROCESSING", "INCOMPLETE_DEPOSIT"]);
const FAILED = new Set(["REFUNDED", "FAILED", "KYT_BLOCKED"]);

export function createNearIntents(config: NearIntentsConfig) {
  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  const maxTimeoutSeconds = config.maxTimeoutSeconds ?? 300;
  const slippage = config.slippage ?? { min: 10, max: 300, default: 50 };
  const quotesPerHour = config.quotesPerHour ?? 20;
  const destination = config.destination;
  const quoteLog = new Map<string, number[]>();
  // Indicative amounts from dry quotes, cached for 10 minutes per origin.
  const indicative = new Map<string, { amount: string; at: number }>();

  const originFor = (network: unknown, asset: unknown) =>
    config.origins.find((o) => o.network === network && typeof asset === "string" && o.asset.toLowerCase() === asset.toLowerCase());

  const quoteBody = (origin: Origin, refundTo: string, slippageBps: number, dry: boolean) => ({
    dry,
    swapType: "EXACT_OUTPUT",
    slippageTolerance: slippageBps,
    originAsset: origin.oneClickAsset,
    depositType: "ORIGIN_CHAIN",
    depositMode: "SIMPLE",
    destinationAsset: config.destinationOneClickAsset,
    amount: destination.amount,
    refundTo,
    refundType: "ORIGIN_CHAIN",
    recipient: destination.recipient,
    recipientType: "DESTINATION_CHAIN",
    deadline: new Date((now() + maxTimeoutSeconds) * 1000).toISOString(),
  });

  async function indicativeAmount(origin: Origin): Promise<string | null> {
    const cached = indicative.get(origin.network);
    if (cached && now() - cached.at < 600) return cached.amount;
    try {
      const dry = await config.oneClick.quote(quoteBody(origin, destination.recipient, slippage.default, true));
      const amount = dry.quote?.amountIn;
      if (!amount || !/^[0-9]+$/.test(amount)) return cached?.amount ?? null;
      indicative.set(origin.network, { amount, at: now() });
      return amount;
    } catch {
      return cached?.amount ?? null;
    }
  }

  function unquoted(origin: Origin, amount: string, resource: string, description: string): NearEntry {
    return {
      scheme: "exact",
      network: origin.network,
      amount,
      asset: origin.asset,
      payTo: "x402:unresolved",
      maxTimeoutSeconds,
      resource,
      description: `${description} Paid with ${origin.label}, delivered as USDG on Robinhood Chain by NEAR Intents; the swap fee is in the amount.`,
      mimeType: "application/json",
      extra: { assetTransferMethod: "transaction-proof", bindingMode: "instrument", assetDeliveryMethod: DELIVERY_METHOD, paymentFlow: "upfront", destination, label: origin.label },
    };
  }

  /** One unquoted entry per origin that 1Click can quote right now (none when it is unreachable). */
  async function entries(resource: string, description: string): Promise<NearEntry[]> {
    const list = await Promise.all(config.origins.map(async (origin) => {
      const amount = await indicativeAmount(origin);
      return amount ? unquoted(origin, amount, resource, description) : null;
    }));
    return list.filter((entry): entry is NearEntry => entry !== null);
  }

  const mac = (binding: Record<string, unknown>) => createHmac("sha256", config.tokenKey).update(canonicalJson(binding), "utf8").digest("base64url");
  const bindingOf = (entry: { network: string; payTo: string; asset: string; amount: string; depositMemo: string }, resource: string, expiry: number) => ({
    domain: TOKEN_DOMAIN,
    network: entry.network,
    payTo: entry.payTo.toLowerCase(),
    depositMemo: entry.depositMemo,
    asset: entry.asset.toLowerCase(),
    amount: entry.amount,
    requestHash: "",
    resource,
    destination: { network: destination.network, asset: destination.asset.toLowerCase(), amount: destination.amount, recipient: destination.recipient.toLowerCase() },
    expiry: String(expiry),
  });

  /** The structure every near-intents payload must have; returns the origin it is for. */
  function checkStructure(decoded: Payload, resource: string, reason: string): Origin {
    const accepted = decoded.accepted;
    const extra = accepted?.extra;
    if (!accepted || accepted.scheme !== "exact" || extra?.assetTransferMethod !== "transaction-proof" || extra.bindingMode !== "instrument" || extra.assetDeliveryMethod !== DELIVERY_METHOD || extra.paymentFlow !== "upfront") {
      throw new PaymentError(reason, "the payment is not a near-intents exact payment");
    }
    if (decoded.resource?.url !== resource) throw new PaymentError(reason, `resource.url must be ${resource}`);
    const origin = originFor(accepted.network, accepted.asset);
    if (!origin) throw new PaymentError(reason, "this origin network and asset are not offered");
    return origin;
  }

  /** A quote payload: allocates a deposit address and returns the quoted entry for the second 402. */
  async function quote(decoded: Payload, resource: string, description: string, client: string): Promise<NearEntry> {
    const origin = checkStructure(decoded, resource, "invalid_exact_near_intents_quote_request");
    const refundTo = decoded.payload?.refundTo;
    if (typeof refundTo !== "string" || !isAddress(refundTo)) throw new PaymentError("invalid_exact_near_intents_quote_request", "payload.refundTo must be your address on the origin network");
    const asked = decoded.payload?.slippageTolerance;
    const slippageBps = typeof asked === "number" && Number.isFinite(asked) ? Math.min(slippage.max, Math.max(slippage.min, Math.round(asked))) : slippage.default;

    // Rate limit per client: each quote allocates a live deposit address at 1Click.
    const hourAgo = now() - 3600;
    const recent = (quoteLog.get(client) ?? []).filter((t) => t > hourAgo);
    if (recent.length >= quotesPerHour) throw new PaymentError("invalid_exact_near_intents_quote_request", `too many quotes: at most ${quotesPerHour} an hour`);
    recent.push(now());
    quoteLog.set(client, recent);
    if (quoteLog.size > 5000) for (const [key, times] of quoteLog) if (!times.some((t) => t > hourAgo)) quoteLog.delete(key);

    const refundDeadline = now() + maxTimeoutSeconds;
    let answer: OneClickQuote;
    try {
      answer = await config.oneClick.quote({ ...quoteBody(origin, getAddress(refundTo), slippageBps, false), deadline: new Date(refundDeadline * 1000).toISOString() });
    } catch (error) {
      throw new PaymentError("invalid_exact_near_intents_quote_unavailable", `no quote from NEAR Intents: ${(error as Error).message.slice(0, 160)}`);
    }
    const q = answer.quote;
    if (!q?.depositAddress || !isAddress(q.depositAddress) || !q.amountIn || !/^[0-9]+$/.test(q.amountIn)) throw new PaymentError("invalid_exact_near_intents_quote_unavailable", "NEAR Intents returned no usable quote");
    if (!quoteMatches(answer)) throw new PaymentError("invalid_exact_near_intents_quote_mismatch", "the quote does not pay our destination terms");
    if (q.depositMemo) throw new PaymentError("invalid_exact_near_intents_quote_unavailable", "deposit memos are not supported");

    const expiry = refundDeadline + TOKEN_GRACE_SECONDS;
    const payTo = getAddress(q.depositAddress);
    const token = `${config.tokenKeyId}.${expiry}.${mac(bindingOf({ network: origin.network, payTo, asset: origin.asset, amount: q.amountIn, depositMemo: "" }, resource, expiry))}`;
    const entry = unquoted(origin, q.amountIn, resource, description);
    return { ...entry, payTo, extra: { ...entry.extra, refundDeadline: new Date(refundDeadline * 1000).toISOString(), operationToken: token } };
  }

  /** 1Click's quote request pays exactly our destination terms. */
  function quoteMatches(answer: OneClickQuote | undefined): boolean {
    const r = answer?.quoteRequest;
    return Boolean(r && r.swapType === "EXACT_OUTPUT" && r.recipient?.toLowerCase() === destination.recipient.toLowerCase() && r.destinationAsset === config.destinationOneClickAsset && r.amount === destination.amount);
  }

  /**
   * A transfer payload. Checks everything except the claim; "ready" hands back the claim so the caller can
   * refuse an unscannable request first and leave the instrument redeemable.
   */
  async function settle(decoded: Payload, resource: string): Promise<NearSettle> {
    const origin = checkStructure(decoded, resource, "invalid_exact_transaction_proof_payload");
    const accepted = decoded.accepted!;
    const txHash = decoded.payload?.transactionId;
    if (typeof txHash !== "string" || !isHex(txHash) || txHash.length !== 66) throw new PaymentError("invalid_exact_transaction_proof_payload", "payload.transactionId must be a transaction hash");
    if (typeof accepted.payTo !== "string" || !isAddress(accepted.payTo) || typeof accepted.amount !== "string" || !/^[0-9]+$/.test(accepted.amount)) {
      throw new PaymentError("invalid_exact_transaction_proof_payload", "accepted must be the quoted entry");
    }
    const payTo = getAddress(accepted.payTo);
    const memo = typeof accepted.extra?.depositMemo === "string" ? accepted.extra.depositMemo : "";

    // 1. The credential.
    const token = accepted.extra?.operationToken;
    const parts = typeof token === "string" ? token.split(".") : [];
    const expiry = Number(parts[1]);
    if (parts.length !== 3 || parts[0] !== config.tokenKeyId || !Number.isInteger(expiry)) throw new PaymentError("invalid_exact_transaction_proof_credential", "operationToken is missing or not ours");
    const expected = Buffer.from(mac(bindingOf({ network: origin.network, payTo, asset: origin.asset, amount: accepted.amount, depositMemo: memo }, resource, expiry)));
    const given = Buffer.from(parts[2]!);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new PaymentError("invalid_exact_transaction_proof_credential", "operationToken does not match this quote");
    if (now() > expiry) throw new PaymentError("invalid_exact_transaction_proof_credential", "operationToken has expired");

    const pending = (status: string) => ({ kind: "pending" as const, receipt: { success: false, errorReason: "settlement_pending", network: origin.network, transaction: txHash, extra: { status } } });

    // 2. The origin transaction: a final transfer of at least the quoted amount to the deposit address.
    const transfer = await config.readOrigin(origin.network, txHash as Hex, origin.asset, payTo).catch((): OriginTransfer => ({ state: "pending" }));
    if (transfer.state === "pending") return pending("ORIGIN_NOT_FINAL");
    if (transfer.state !== "final") throw new PaymentError("invalid_exact_transaction_proof_transfer_mismatch", "the transaction has no transfer of the asset to the deposit address");
    if (transfer.amount < BigInt(accepted.amount)) throw new PaymentError("invalid_exact_transaction_proof_insufficient_amount", "the transfer is less than the quoted amount");

    // 3. Delivery by 1Click.
    await config.oneClick.submit?.(txHash, payTo).catch(() => {});
    let status: OneClickStatus;
    try {
      status = await config.oneClick.status(payTo);
    } catch {
      return pending("STATUS_UNAVAILABLE");
    }
    if (!quoteMatches(status.quoteResponse)) throw new PaymentError("invalid_exact_near_intents_quote_mismatch", "the deposit address does not pay our destination terms");
    const state = status.status ?? "";
    if (FAILED.has(state)) throw new PaymentError("invalid_exact_near_intents_payment_failed", `NEAR Intents did not deliver (${state}); a refund goes to your refundTo address`);
    if (PENDING.has(state)) return pending(state);
    if (state !== "SUCCESS") return pending(state || "UNKNOWN");

    // 4. Our own check on Robinhood Chain: the treasury received the price in a delivery transaction.
    const deliveries = (status.swapDetails?.destinationChainTxHashes ?? []).map((t) => t.hash).filter((h): h is string => typeof h === "string" && isHex(h) && h.length === 66);
    let delivered = 0n;
    for (const hash of deliveries) delivered += await config.readDelivery(hash as Hex, destination.asset, destination.recipient).catch(() => 0n);
    if (delivered < BigInt(destination.amount)) return pending("DELIVERY_NOT_SEEN");

    const key = `${origin.network}:${payTo.toLowerCase()}${memo ? `:${memo}` : ""}`;
    return {
      kind: "ready",
      receipt: { success: true, network: origin.network, transaction: txHash, payer: transfer.from, amount: accepted.amount, extra: { destinationNetwork: destination.network, destinationTxHash: deliveries[0], destinationAmount: destination.amount } },
      claim: () => now() <= expiry && config.claims.claim(key, expiry),
    };
  }

  return { entries, quote, settle, slippage, origins: config.origins };
}

export interface Payload {
  x402Version?: number;
  resource?: { url?: string };
  accepted?: { scheme?: string; network?: string; asset?: string; amount?: string; payTo?: string; extra?: Record<string, unknown> & { assetDeliveryMethod?: string } };
  payload?: { type?: string; refundTo?: unknown; slippageTolerance?: unknown; transactionId?: unknown };
}

/** The decoded payment header when it is a near-intents payment, else null (the USDG path handles it). */
export function nearPayload(header: string): Payload | null {
  try {
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Payload;
    return decoded?.accepted?.extra?.assetDeliveryMethod === DELIVERY_METHOD ? decoded : null;
  } catch {
    return null;
  }
}

/** The 1Click API over HTTPS. A JWT (optional) avoids the unauthenticated fee. */
export function oneClickHttp(baseUrl = "https://1click.chaindefuser.com", jwt?: string): OneClickApi {
  const headers = { "content-type": "application/json", ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) };
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`1Click ${response.status}: ${String((body as { message?: string }).message ?? "").slice(0, 160)}`);
    return body;
  };
  return {
    quote: (body) => call("/v0/quote", { method: "POST", body: JSON.stringify(body) }) as Promise<OneClickQuote>,
    status: (depositAddress) => call(`/v0/status?depositAddress=${encodeURIComponent(depositAddress)}`) as Promise<OneClickStatus>,
    submit: async (txHash, depositAddress) => {
      await call("/v0/deposit/submit", { method: "POST", body: JSON.stringify({ txHash, depositAddress }) });
    },
  };
}

/** USDC on Base and Arbitrum: the origins offered by default. */
export const DEFAULT_ORIGINS: Origin[] = [
  { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", oneClickAsset: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", label: "USDC on Base" },
  { network: "eip155:42161", asset: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", oneClickAsset: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", label: "USDC on Arbitrum" },
];
export const USDG_ONECLICK = "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near";

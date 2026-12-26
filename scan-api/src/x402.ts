// x402 "exact" payments in USDG on Robinhood Chain, verified and settled by this server itself.
//
// Flow (x402 v2, https://github.com/coinbase/x402):
//   1. A request without payment gets HTTP 402. The PAYMENT-REQUIRED header (base64 JSON) and the
//      body carry what to pay: scheme "exact", network eip155:4663, the USDG contract, amount, payTo.
//   2. The client signs an EIP-3009 TransferWithAuthorization for that amount and repeats the request
//      with PAYMENT-SIGNATURE (base64 JSON payload). v1 clients send X-PAYMENT; both are accepted.
//   3. We check the payload against our own requirements, recover the signer from the EIP-712
//      signature, check the time window, the nonce and the payer's balance, then submit
//      transferWithAuthorization from our relayer wallet (which pays the gas) and wait for the receipt.
//   4. The response carries PAYMENT-RESPONSE (base64 JSON: success, transaction, network, payer).
// Nothing is charged unless the transfer is mined; a nonce can only ever be used once on chain.

import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  getAddress,
  isAddress,
  isHex,
  parseAbi,
  parseSignature,
  recoverTypedDataAddress,
} from "viem";

export const NETWORK = "eip155:4663";
export const CHAIN_ID = 4663;
/** USDG (Global Dollar) on Robinhood Chain. Its EIP-712 domain: name "Global Dollar", version "1". */
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const USDG_DOMAIN = { name: "Global Dollar", version: "1" } as const;

export const TOKEN_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface PriceConfig {
  /** Atomic units (USDG has 6 decimals): 100000 = 0.10 USDG. */
  amount: bigint;
  payTo: Address;
  /** The token contract; USDG in production, a mock with the same interface in tests. */
  asset: Address;
  /** The token's EIP-712 domain. */
  domain: { name: string; version: string };
  maxTimeoutSeconds: number;
}

export interface Requirements {
  scheme: "exact";
  network: typeof NETWORK;
  amount: string;
  /** The same value under its x402 v1 name, for v1 clients. */
  maxAmountRequired: string;
  asset: Address;
  payTo: Address;
  maxTimeoutSeconds: number;
  resource: string;
  description: string;
  mimeType: string;
  extra: { name: string; version: string };
}

export function requirements(price: PriceConfig, resource: string, description: string): Requirements {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: price.amount.toString(),
    maxAmountRequired: price.amount.toString(),
    asset: price.asset,
    payTo: price.payTo,
    maxTimeoutSeconds: price.maxTimeoutSeconds,
    resource,
    description,
    mimeType: "application/json",
    extra: { ...price.domain },
  };
}

/** The 402 body (also sent base64-encoded in the PAYMENT-REQUIRED header). `more` are further accepts[]
 *  entries for the same resource (the cross-chain ones, near-intents.ts); `first` goes before `req`. */
export function paymentRequired(req: Requirements, error?: string, more: object[] = [], first: object[] = []) {
  return {
    x402Version: 2,
    ...(error ? { error } : {}),
    resource: { url: req.resource, description: req.description, mimeType: req.mimeType },
    accepts: [...first, req, ...more],
  };
}

export const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

export class PaymentError extends Error {
  /** Machine-readable reason, as in the x402 spec (invalid_payload, invalid_signature, ...). */
  reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface Authorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

export interface Payment {
  authorization: Authorization;
  signature: Hex;
}

/** Reads PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1): base64 JSON with payload.{signature, authorization}. */
export function parsePaymentHeader(header: string): Payment {
  let decoded: { x402Version?: number; scheme?: string; network?: string; accepted?: { scheme?: string; network?: string }; payload?: { signature?: string; authorization?: Record<string, string> } };
  try {
    decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw new PaymentError("invalid_payload", "the payment header is not base64 JSON");
  }
  const scheme = decoded.accepted?.scheme ?? decoded.scheme;
  const network = decoded.accepted?.network ?? decoded.network;
  if (scheme !== "exact") throw new PaymentError("unsupported_scheme", "only the exact scheme is accepted");
  if (network !== NETWORK && network !== "robinhood") throw new PaymentError("invalid_network", `pay on ${NETWORK}`);
  const signature = decoded.payload?.signature;
  const auth = decoded.payload?.authorization;
  if (!auth || typeof signature !== "string" || !isHex(signature)) throw new PaymentError("invalid_payload", "payload.signature and payload.authorization are required");
  const uint = (value: unknown, field: string) => {
    if (typeof value !== "string" && typeof value !== "number") throw new PaymentError("invalid_payload", `authorization.${field} is missing`);
    try {
      const n = BigInt(value);
      if (n < 0n) throw new Error();
      return n;
    } catch {
      throw new PaymentError("invalid_payload", `authorization.${field} is not a number`);
    }
  };
  if (!isAddress(auth.from ?? "") || !isAddress(auth.to ?? "")) throw new PaymentError("invalid_payload", "authorization.from and .to must be addresses");
  if (!/^0x[0-9a-fA-F]{64}$/.test(auth.nonce ?? "")) throw new PaymentError("invalid_payload", "authorization.nonce must be 32 bytes");
  return {
    signature,
    authorization: {
      from: getAddress(auth.from),
      to: getAddress(auth.to),
      value: uint(auth.value, "value"),
      validAfter: uint(auth.validAfter, "validAfter"),
      validBefore: uint(auth.validBefore, "validBefore"),
      nonce: auth.nonce as Hex,
    },
  };
}

/** Checks everything that does not need the chain: amount, recipient, time window, signature. */
export async function verifyOffChain(payment: Payment, price: PriceConfig, nowSeconds: bigint): Promise<void> {
  const { authorization: auth } = payment;
  if (auth.to.toLowerCase() !== price.payTo.toLowerCase()) throw new PaymentError("invalid_exact_evm_payload_recipient_mismatch", "the payment goes to the wrong address");
  if (auth.value < price.amount) throw new PaymentError("invalid_exact_evm_payload_authorization_value", "the payment is less than the price");
  if (auth.validAfter > nowSeconds) throw new PaymentError("invalid_exact_evm_payload_authorization_valid_after", "the payment is not valid yet");
  if (auth.validBefore < nowSeconds + 6n) throw new PaymentError("invalid_exact_evm_payload_authorization_valid_before", "the payment expires too soon");
  if (auth.validBefore - nowSeconds > BigInt(price.maxTimeoutSeconds) + 600n) throw new PaymentError("invalid_exact_evm_payload_authorization_valid_before", "the payment window is too long");
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      domain: { name: price.domain.name, version: price.domain.version, chainId: CHAIN_ID, verifyingContract: price.asset },
      types: AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: auth,
      signature: payment.signature,
    });
  } catch {
    throw new PaymentError("invalid_exact_evm_payload_signature", "the payment signature is malformed");
  }
  if (signer.toLowerCase() !== auth.from.toLowerCase()) throw new PaymentError("invalid_exact_evm_payload_signature", "the payment signature does not match the payer");
}

export interface SettleResult {
  success: true;
  transaction: Hex;
  network: typeof NETWORK;
  payer: Address;
}

/** Checks the nonce and balance on chain, then submits the transfer and waits for it to be mined. */
export async function settle(payment: Payment, price: PriceConfig, publicClient: PublicClient, relayer: WalletClient): Promise<SettleResult> {
  const { authorization: auth } = payment;
  const [used, balance] = await Promise.all([
    publicClient.readContract({ address: price.asset, abi: TOKEN_ABI, functionName: "authorizationState", args: [auth.from, auth.nonce] }),
    publicClient.readContract({ address: price.asset, abi: TOKEN_ABI, functionName: "balanceOf", args: [auth.from] }),
  ]);
  if (used) throw new PaymentError("invalid_exact_evm_payload_authorization_nonce", "this payment was already used");
  if (balance < auth.value) throw new PaymentError("insufficient_funds", "the payer does not hold enough USDG");
  const { r, s, v, yParity } = parseSignature(payment.signature);
  const args = [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(27 + (yParity ?? 0))), r, s] as const;
  let hash: Hex;
  try {
    // Simulate first: a payment that would revert costs us no gas.
    const { request } = await publicClient.simulateContract({ address: price.asset, abi: TOKEN_ABI, functionName: "transferWithAuthorization", args, account: relayer.account! });
    hash = await relayer.writeContract(request);
  } catch (error) {
    throw new PaymentError("unexpected_settle_error", `the transfer would fail: ${(error as { shortMessage?: string }).shortMessage ?? (error as Error).message}`);
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new PaymentError("unexpected_settle_error", "the transfer reverted on chain");
  return { success: true, transaction: hash, network: NETWORK, payer: auth.from };
}

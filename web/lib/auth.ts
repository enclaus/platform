// Wallet sign-in (Sign-In with Ethereum, EIP-4361) and the session cookie. Pure functions, no
// framework: the API routes call these, and the tests call them directly.
//
// Flow: GET nonce -> the server returns a random nonce and keeps it in a short-lived signed cookie
//       -> the wallet signs a SIWE message containing it -> POST verify checks domain, chain,
//       nonce, times and signature -> the server sets a signed session cookie (HttpOnly).
// Tokens are "payload.signature" with HMAC-SHA256 over the payload; WebCrypto only, so this runs
// the same in Node and in Cloudflare Workers.
//
// Signatures: ordinary wallets (EOAs) are checked offline. Anything else is checked on chain through
// the given client: smart-contract wallets (ERC-1271), including smart accounts not deployed yet
// (ERC-6492 wrapped signatures), via viem's universal signature check. Sealing keys from smart
// accounts are guarded separately (core sealingSignatureProblem): the signature must repeat.

import { type Address, getAddress, verifyMessage } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";

export const CHAIN_ID = 4663;
export const SESSION_COOKIE = "enclaus_session";
export const NONCE_COOKIE = "enclaus_nonce";
export const SESSION_SECONDS = 7 * 24 * 3600;
export const NONCE_SECONDS = 10 * 60;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

// ---------------------------------------------------------------- signed tokens

const encoder = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new AuthError("SESSION_SECRET must be at least 32 characters");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Signs a small JSON payload. `kind` keeps a nonce token from being accepted as a session. */
export async function signToken(kind: "session" | "nonce", data: Record<string, string | number>, secret: string): Promise<string> {
  const payload = b64url(encoder.encode(JSON.stringify({ k: kind, ...data })));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(payload)));
  return `${payload}.${b64url(signature)}`;
}

/** Returns the payload if the token is genuine, of the right kind and not expired; otherwise null. */
export async function readToken(kind: "session" | "nonce", token: string | undefined, secret: string, nowSeconds: number): Promise<Record<string, string | number> | null> {
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64url(signature), encoder.encode(payload));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    if (data.k !== kind || typeof data.exp !== "number" || data.exp <= nowSeconds) return null;
    return data;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- sign-in

export function newNonce(): string {
  // SIWE nonces are alphanumeric, at least 8 characters.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The message the wallet signs (built in the browser; here for tests and for the server's own checks). */
/** The message the wallet signs to sign in (shared with worker agents, so it lives in core). */
export { signInMessage } from "@enclaus/core";

/**
 * Checks a signed SIWE message against the nonce this server issued and the domain it serves.
 * Returns the signer's checksummed address, or throws AuthError with a reason safe to show.
 */
export interface SignatureChecker {
  verifyMessage(args: { address: Address; message: string; signature: `0x${string}` }): Promise<boolean>;
}

export async function verifySignIn(args: { message: string; signature: `0x${string}`; expectedNonce: string; domain: string; now: Date; chain?: SignatureChecker }): Promise<Address> {
  let fields;
  try {
    fields = parseSiweMessage(args.message);
  } catch {
    throw new AuthError("not a sign-in message");
  }
  if (!fields.address) throw new AuthError("the message has no address");
  if (fields.chainId !== CHAIN_ID) throw new AuthError("wrong chain");
  const valid = validateSiweMessage({ message: fields, domain: args.domain, nonce: args.expectedNonce, time: args.now });
  if (!valid) throw new AuthError("the message is for another site, an old nonce, or has expired");
  // Offline first (EOA, no RPC); then on chain for smart-contract wallets, when a client is given.
  let signed = await verifyMessage({ address: fields.address, message: args.message, signature: args.signature }).catch(() => false);
  if (!signed && args.chain) signed = await args.chain.verifyMessage({ address: fields.address, message: args.message, signature: args.signature }).catch(() => false);
  if (!signed) throw new AuthError("the signature does not match the address");
  return getAddress(fields.address);
}

/** Cookie attributes. Secure everywhere except plain-http localhost during development. */
export function cookieOptions(maxAge: number, secure: boolean) {
  return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge };
}

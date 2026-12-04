// A wallet's two identities in Enclaus, shared by the browser app and worker agents so both get
// the same results from the same wallet:
//   - the sign-in message (Sign-In with Ethereum, EIP-4361) the server checks
//   - the sealing key (X25519), derived from one signature over a fixed message. The same wallet
//     gives the same key anywhere; anyone holding that exact signature can open what was sealed
//     to the wallet, so the message says where to sign it.

import { type Address, type Hex, sha256, toBytes } from "viem";
import { createSiweMessage } from "viem/siwe";
import { type KeyPair, keyPairFromSeed } from "./sealing.ts";
import { type XWingKeyPair, xwingKeyPairFromSeed } from "./sealing-v2.ts";

export const SIGN_IN_CHAIN_ID = 4663;
export const SIGN_IN_SECONDS = 10 * 60;

export function signInMessage(args: { address: Address; domain: string; uri: string; nonce: string; issuedAt: Date }): string {
  return createSiweMessage({
    address: args.address,
    chainId: SIGN_IN_CHAIN_ID,
    domain: args.domain,
    nonce: args.nonce,
    uri: args.uri,
    version: "1",
    issuedAt: args.issuedAt,
    expirationTime: new Date(args.issuedAt.getTime() + SIGN_IN_SECONDS * 1000),
    statement: "Sign in to Enclaus. This does not send a transaction or cost anything.",
  });
}

export function sealingKeyMessage(address: Address): string {
  return [
    "Unlock your Enclaus sealing key (v1)",
    "",
    "This creates the private key that opens your sealed tasks. It is not a transaction and costs nothing.",
    "Only sign this on enclaus.dev: anyone with this signature can read what was sealed to you.",
    "",
    `Wallet: ${address.toLowerCase()}`,
  ].join("\n");
}

/** The key pair for a signature over sealingKeyMessage. Hashes the signature (domain-separated) to a 32-byte seed. */
export function sealingKeyFromSignature(signature: Hex): Promise<KeyPair> {
  const seed = toBytes(sha256(new Uint8Array([...toBytes("enclaus-sealing-key:v1|"), ...toBytes(signature)])));
  return keyPairFromSeed(seed);
}

/**
 * The format v2 (X-Wing, hybrid post-quantum) key pair for the same signature as v1. The seed uses
 * its own domain label, so the two keys are unrelated, and a person needs no second signature.
 */
export function sealingKeyV2FromSignature(signature: Hex): Promise<XWingKeyPair> {
  const seed = toBytes(sha256(new Uint8Array([...toBytes("enclaus-sealing-key:v2|"), ...toBytes(signature)])));
  return xwingKeyPairFromSeed(seed);
}

/** Suffix of an ERC-6492 signature: a smart account that is not deployed yet signs with its deploy data. */
const ERC6492_SUFFIX = "6492649264926492649264926492649264926492649264926492649264926492";

/**
 * Whether a signature can carry a sealing key. The key is derived from the signature, so the same
 * wallet must produce the same signature every time, or what was sealed to it is lost. Ordinary
 * wallets (65-byte ECDSA, deterministic) can. A smart-account signature is trusted only when a
 * second signature over the same message is identical; ERC-6492 signatures never are reused
 * (they change once the account is deployed). Returns null when fine, else a reason to show.
 */
export function sealingSignatureProblem(first: Hex, second?: Hex): string | null {
  const hex = first.toLowerCase().replace(/^0x/, "");
  if (hex.endsWith(ERC6492_SUFFIX)) {
    return "This smart account is not deployed on Robinhood Chain yet, so its signature will change after deployment. Make one transaction with it first, then unlock again.";
  }
  if (hex.length === 130) return null; // 65-byte ECDSA: the same key signs the same message the same way
  if (second === undefined) return "check-again"; // the caller asks the wallet to sign once more and compares
  if (second.toLowerCase() !== first.toLowerCase()) {
    return "This wallet signs the same message differently each time (common with passkey wallets), so it cannot hold a sealing key: what you seal could not be opened again. Use a wallet with repeatable signatures, such as an ordinary wallet or a Safe.";
  }
  return null;
}

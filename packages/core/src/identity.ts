// A wallet's two identities in Enclaus, shared by the browser app and worker agents so both get
// the same results from the same wallet:
//   - the sign-in message (Sign-In with Ethereum, EIP-4361) the server checks
//   - the sealing key (X25519), derived from one signature over a fixed message. The same wallet
//     gives the same key anywhere; anyone holding that exact signature can open what was sealed
//     to the wallet, so the message says where to sign it.

import { type Address, type Hex, sha256, toBytes } from "viem";
import { createSiweMessage } from "viem/siwe";
import { type KeyPair, keyPairFromSeed } from "./sealing.ts";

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

// A wallet's two identities in Enclaus, shared by the browser app and worker agents so both get
// the same results from the same wallet:
//   - the sign-in message (Sign-In with Ethereum, EIP-4361) the server checks
//   - the sealing keys, derived from one signature over a fixed message: v1 (X25519) and v2
//     (X-Wing) from the signature alone, and v3 (X-Wing) from the signature plus a local secret.
//     New data is sealed only to v3; v1 and v2 stay to open older boxes. Anyone holding that exact
//     signature can rebuild v1 and v2, so the message says where to sign it.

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

// ---------------------------------------------------------------- v3: signature + local secret
//
// The v2 seed above comes from the wallet signature alone. Ordinary wallets sign deterministically
// (RFC 6979), so anyone who later recovers the wallet's secp256k1 key (a quantum computer, from the
// public key on chain) can rebuild that signature and the X-Wing key: person-sealed boxes would only
// be as strong as ECDSA. The v3 seed also mixes in 32 random bytes the person keeps (a file next to an
// agent's wallet key, IndexedDB + a backup file in the browser). Neither the secret alone nor the
// wallet alone rebuilds the key. Boxes stay format v2; only how the person's key is made changes.
// See docs/plan-pq-v3.md.

export const SEALING_SECRET_BYTES = 32;
const BACKUP_KIND = "enclaus-sealing-secret";

/** The v3 key pair: seed = sha256("enclaus-sealing-key:v3|" ‖ signature ‖ localSecret). */
export function sealingKeyV3FromSignature(signature: Hex, localSecret: Uint8Array): Promise<XWingKeyPair> {
  checkSealingSecret(localSecret);
  const seed = toBytes(sha256(new Uint8Array([...toBytes("enclaus-sealing-key:v3|"), ...toBytes(signature), ...localSecret])));
  return xwingKeyPairFromSeed(seed);
}

/** 32 fresh random bytes for a new v3 key. */
export function newSealingSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SEALING_SECRET_BYTES));
}

/** Refuses anything but 32 bytes, and all zeros (an unset buffer, never a real secret). */
export function checkSealingSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.length !== SEALING_SECRET_BYTES) throw new Error(`the sealing secret must be ${SEALING_SECRET_BYTES} bytes`);
  if (secret.every((byte) => byte === 0)) throw new Error("the sealing secret is all zeros");
}

export function sealingSecretToHex(secret: Uint8Array): string {
  checkSealingSecret(secret);
  return Array.from(secret, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The backup file the browser makes (enclaus-sealing-<address>.json). Agents may use the same file. */
export interface SealingBackup {
  kind: typeof BACKUP_KIND;
  v: 1;
  /** The wallet this secret belongs to, lower case. */
  address: string;
  /** The 32-byte secret, hex. Opens nothing without the same wallet's signature. */
  secret: string;
  /** Key id of the v3 key it gives with this wallet: lets an import check it is the right file. */
  keyId: string;
  createdAt: string;
  note: string;
}

export function sealingBackup(address: Address, secret: Uint8Array, keyId: string, createdAt = new Date()): SealingBackup {
  return {
    kind: BACKUP_KIND,
    v: 1,
    address: address.toLowerCase(),
    secret: sealingSecretToHex(secret),
    keyId,
    createdAt: createdAt.toISOString(),
    note: "Enclaus sealing secret. Together with this wallet's signature it opens what was sealed to you. Keep it private; without it you cannot read your sealed tasks on a new device.",
  };
}

/**
 * Reads a sealing secret from text: 64 hex characters (optionally 0x), or a backup file. A backup
 * for another wallet is refused when `address` is given.
 */
export function parseSealingSecret(text: string, address?: Address): Uint8Array {
  const trimmed = text.trim();
  let hex = trimmed;
  if (trimmed.startsWith("{")) {
    let backup: Partial<SealingBackup>;
    try {
      backup = JSON.parse(trimmed) as Partial<SealingBackup>;
    } catch {
      throw new Error("the sealing secret file is not valid JSON");
    }
    if (backup.kind !== BACKUP_KIND || backup.v !== 1 || typeof backup.secret !== "string") throw new Error("this is not an Enclaus sealing secret backup");
    if (address && backup.address?.toLowerCase() !== address.toLowerCase()) throw new Error(`this backup is for wallet ${backup.address}, not ${address.toLowerCase()}`);
    hex = backup.secret;
  }
  hex = hex.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("the sealing secret must be 64 hex characters (32 bytes)");
  const secret = new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
  checkSealingSecret(secret);
  return secret;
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

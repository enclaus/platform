// Sealed boxes, format v2: hybrid post-quantum. Same job as sealing.ts (v1), but the shared secret
// comes from X-Wing (ML-KEM-768 + X25519, draft-connolly-cfrg-xwing-kem-10), so opening a box needs
// both ML-KEM-768 and X25519 broken. v1 boxes stored today can be opened by anyone who later breaks
// X25519 ("harvest now, decrypt later"); v2 closes that gap for new boxes. See docs/pq-sealing-plan.md.
//
// Format v2, per recipient:
//   X-Wing encapsulate(recipient public key)  ->  KEM ciphertext (1120 bytes) + shared secret (32 bytes)
//   HKDF-SHA256(secret, salt = keyId, info = "enclaus-seal:v2|" + context) -> AES-256-GCM key
//   AES-256-GCM(plaintext, 12-byte random nonce, additional data = "enclaus-seal:v2|" + context)
// keyId = SHA-256 of the 1216-byte X-Wing public key; it names the recipient (the key itself is too
// long to repeat in every box). X-Wing's own combiner already binds the KEM ciphertext and the
// recipient's X25519 key; the keyId salt binds the whole public key on top.
//
// X-Wing comes from @noble/post-quantum (pure JS). As of 0.7.1 (2026-12) that library is self-audited,
// not independently audited: the test file checks it against the draft's published test vector.
// SHA-256, HKDF and AES-GCM stay on WebCrypto, as in v1.

import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { type KeyPair, type SealedBox, SealError, boxHash, open as openV1, seal as sealV1 } from "./sealing.ts";

const VERSION = 2;
const ALGORITHM = "XWING-HKDF-SHA256-AES256GCM";
const LABEL = "enclaus-seal:v2|";
const PUBLIC_KEY_BYTES = 1216;
const KEM_BYTES = 1120;

export interface SealedBoxV2 {
  v: 2;
  alg: typeof ALGORITHM;
  /** Recipient key id, hex (32 bytes): SHA-256 of the recipient's X-Wing public key. */
  to: string;
  /** X-Wing ciphertext, hex (1120 bytes). */
  kem: string;
  /** AES-GCM nonce, hex (12 bytes). */
  nonce: string;
  /** Ciphertext with the 16-byte GCM tag, hex. */
  ct: string;
}

export type SealedBundleV2 = Record<string, SealedBoxV2>;

/** A box of either format. */
export type AnySealedBox = SealedBox | SealedBoxV2;

export interface XWingKeyPair {
  /** X-Wing public key, hex (1216 bytes). Safe to publish. */
  publicKey: string;
  /** SHA-256 of the public key, hex. What boxes name in `to`. */
  keyId: string;
  /** The 32-byte X-Wing secret key (the seed). Never leaves the holder. */
  secretKey: Uint8Array;
}

/**
 * The same X-Wing key pair every time for the same 32-byte seed (X-Wing's secret key is the seed
 * itself). The app derives the seed from a wallet signature, as for v1, with its own domain label.
 */
export async function xwingKeyPairFromSeed(seed: Uint8Array): Promise<XWingKeyPair> {
  if (seed.length !== 32) throw new SealError("An X-Wing seed must be 32 bytes");
  const { publicKey, secretKey } = xwing.keygen(new Uint8Array(seed));
  return { publicKey: toHex(publicKey), keyId: await keyIdOf(publicKey), secretKey };
}

/** A new random X-Wing key pair. */
export async function generateXWingKeyPair(): Promise<XWingKeyPair> {
  return xwingKeyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)));
}

/** Key id of an X-Wing public key (hex in, hex out). */
export async function xwingKeyId(publicKeyHex: string): Promise<string> {
  return keyIdOf(fromHex(publicKeyHex, PUBLIC_KEY_BYTES, "X-Wing public key"));
}

export async function sealV2(plaintext: Uint8Array | string, recipientPublicKey: string, context: string): Promise<SealedBoxV2> {
  checkContext(context);
  const publicKey = fromHex(recipientPublicKey, PUBLIC_KEY_BYTES, "X-Wing public key");
  const keyId = await keyIdOf(publicKey);
  const { cipherText, sharedSecret } = xwing.encapsulate(publicKey);
  const key = await deriveKey(sharedSecret, fromHex(keyId), context);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const bytes = typeof plaintext === "string" ? new TextEncoder().encode(plaintext) : new Uint8Array(plaintext);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(context) }, key, bytes));
  return { v: VERSION, alg: ALGORITHM, to: keyId, kem: toHex(cipherText), nonce: toHex(nonce), ct: toHex(ct) };
}

/** Opens a v2 box. Throws SealError if the key, the context or any byte of the box is wrong. */
export async function openV2(box: SealedBoxV2, keyPair: XWingKeyPair, context: string): Promise<Uint8Array> {
  checkContext(context);
  if (box.v !== VERSION || box.alg !== ALGORITHM) throw new SealError(`Unsupported box version ${box.v} / ${box.alg}`);
  // A KEM never fails on the wrong key (it just yields another secret), so check the recipient first
  // for a clear error; AES-GCM would refuse anyway.
  if (normalizeHex(box.to) !== keyPair.keyId) throw new SealError("This box was sealed to another key");
  const kem = fromHex(box.kem, KEM_BYTES, "kem");
  const nonce = fromHex(box.nonce, 12, "nonce");
  const ct = fromHex(box.ct);
  try {
    const sharedSecret = xwing.decapsulate(kem, keyPair.secretKey);
    const key = await deriveKey(sharedSecret, fromHex(keyPair.keyId), context);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(context) }, key, ct));
  } catch (error) {
    if (error instanceof SealError) throw error;
    throw new SealError("Cannot open this box: wrong key, wrong context, or the box was changed");
  }
}

/** Seals the same plaintext to each named recipient's X-Wing public key. */
export async function sealForV2(plaintext: Uint8Array | string, recipients: Record<string, string>, context: string): Promise<SealedBundleV2> {
  const bundle: SealedBundleV2 = {};
  for (const [name, publicKey] of Object.entries(recipients)) bundle[name] = await sealV2(plaintext, publicKey, context);
  return bundle;
}

/** SHA-256 of a v2 box's fields in a fixed order: the box's id, like boxHash for v1. */
export async function boxHashV2(box: SealedBoxV2): Promise<string> {
  const text = [box.v, box.alg, box.to, box.kem, box.nonce, box.ct].join("|");
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** The id of a box of either format (boxHash for v1, boxHashV2 for v2). */
export async function boxHashAny(box: AnySealedBox): Promise<string> {
  return box.v === 2 ? boxHashV2(box) : boxHash(box);
}

/**
 * The keys a holder may have: v1 (X25519, CryptoKey), v2 (X-Wing from the wallet signature alone)
 * and v3 (X-Wing from the signature plus a local secret, identity.ts). v2 and v3 are both X-Wing keys
 * and open format v2 boxes; the box's `to` (key id) says which one it was sealed to.
 */
export interface SealingKeys {
  v1?: KeyPair | CryptoKey;
  v2?: XWingKeyPair;
  v3?: XWingKeyPair | null;
}

/** Opens a box of either format with whichever key fits it. */
export async function openAny(box: AnySealedBox, keys: SealingKeys, context: string): Promise<Uint8Array> {
  if (box.v === 2) {
    const candidates = [keys.v3, keys.v2].filter((key): key is XWingKeyPair => Boolean(key));
    if (candidates.length === 0) throw new SealError("This is a v2 (X-Wing) box and no X-Wing key was given");
    // Try the key the box names first; fall back to the others so the error stays "cannot open".
    const named = candidates.find((key) => key.keyId === box.to) ?? candidates[0];
    return openV2(box, named, context);
  }
  if (!keys.v1) throw new SealError("This is a v1 (X25519) box and no v1 key was given");
  return openV1(box, keys.v1 instanceof CryptoKey ? keys.v1 : keys.v1.privateKey, context);
}

export async function openAnyText(box: AnySealedBox, keys: SealingKeys, context: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await openAny(box, keys, context));
}

/**
 * The box sealed to one of these keys, preferring the newest key: v3 (key id), then v2 (key id),
 * then v1 (the X25519 public key itself). Used to find a person's own copy of the terms.
 */
export function findOwnBox<T extends { to: string }>(boxes: readonly T[] | undefined, keys: SealingKeys): T | undefined {
  if (!boxes) return undefined;
  const v1 = keys.v1 && !(keys.v1 instanceof CryptoKey) ? keys.v1.publicKey : undefined;
  for (const id of [keys.v3?.keyId, keys.v2?.keyId, v1]) {
    const box = id ? boxes.find((candidate) => candidate.to === id) : undefined;
    if (box) return box;
  }
  return undefined;
}

/** Which format a hex public key is for: 32 bytes = v1 (X25519), 1216 bytes = v2 (X-Wing). */
export function sealingKeyVersion(publicKey: string): 1 | 2 | null {
  const clean = normalizeHex(publicKey);
  if (!/^[0-9a-f]*$/.test(clean)) return null;
  if (clean.length === 64) return 1;
  if (clean.length === PUBLIC_KEY_BYTES * 2) return 2;
  return null;
}

/** Seals to a public key of either format, choosing the format from the key. */
export async function sealTo(plaintext: Uint8Array | string, publicKey: string, context: string): Promise<AnySealedBox> {
  const version = sealingKeyVersion(publicKey);
  if (version === 2) return sealV2(plaintext, publicKey, context);
  if (version === 1) return sealV1(plaintext, publicKey, context);
  throw new SealError("Not a sealing public key (expected 32 or 1216 bytes of hex)");
}

/** What a box sealed to this key carries in `to`: the key itself (v1) or its key id (v2). */
export async function recipientIdOf(publicKey: string): Promise<string> {
  const version = sealingKeyVersion(publicKey);
  if (version === 2) return xwingKeyId(publicKey);
  if (version === 1) return normalizeHex(publicKey);
  throw new SealError("Not a sealing public key (expected 32 or 1216 bytes of hex)");
}

export function isSealedBoxV2(box: unknown): box is SealedBoxV2 {
  return typeof box === "object" && box !== null && (box as { v?: unknown }).v === VERSION;
}

// ---------------------------------------------------------------- helpers

async function keyIdOf(publicKey: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(publicKey))));
}

async function deriveKey(sharedSecret: Uint8Array, keyId: Uint8Array<ArrayBuffer>, context: string): Promise<CryptoKey> {
  const hkdfKey = await crypto.subtle.importKey("raw", new Uint8Array(sharedSecret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: keyId, info: new TextEncoder().encode(LABEL + context) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function aad(context: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(LABEL + context);
}

function checkContext(context: string): void {
  if (!/^[A-Za-z0-9:_.-]{1,128}$/.test(context)) throw new SealError(`Context must be 1-128 of A-Z a-z 0-9 : _ . -, got "${context}"`);
}

function normalizeHex(hex: string): string {
  return (hex.startsWith("0x") ? hex.slice(2) : hex).toLowerCase();
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string, expectedLength?: number, field = "value"): Uint8Array<ArrayBuffer> {
  const clean = normalizeHex(hex);
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) throw new SealError(`${field} is not hex`);
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  if (expectedLength !== undefined && bytes.length !== expectedLength) throw new SealError(`${field} must be ${expectedLength} bytes`);
  return bytes;
}

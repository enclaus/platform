// Sealed boxes: encrypt bytes so only the holder of one X25519 private key can open them.
// Used for task terms (sealed to the arbiter, the requester and later the claiming worker), the
// exploit (sealed to the arbiter and the requester) and verdict details.
//
// Format v1, per recipient:
//   ephemeral X25519 key pair  ->  ECDH with the recipient's public key  ->  shared secret
//   HKDF-SHA256(secret, salt = ephemeralPub ‖ recipientPub, info = "enclaus-seal:v1|" + context) -> AES-256-GCM key
//   AES-256-GCM(plaintext, 12-byte random nonce, additional data = "enclaus-seal:v1|" + context)
// The context names what the box is for (e.g. "task-terms:0148"). Opening with another context
// fails, so a box cannot be replayed as something else.
//
// WebCrypto only (no libraries), so this exact file runs in Node 24 and current browsers.
// Kept free of other imports on purpose: the browser check loads it on its own.

const VERSION = 1;
const ALGORITHM = "X25519-HKDF-SHA256-AES256GCM";
const LABEL = "enclaus-seal:v1|";

export interface SealedBox {
  v: 1;
  alg: typeof ALGORITHM;
  /** Recipient public key, hex (32 bytes). Lets a reader tell which key opens this box. */
  to: string;
  /** Ephemeral public key, hex (32 bytes). */
  epk: string;
  /** AES-GCM nonce, hex (12 bytes). */
  nonce: string;
  /** Ciphertext with the 16-byte GCM tag, hex. */
  ct: string;
}

/** The same plaintext sealed separately to several named recipients. */
export type SealedBundle = Record<string, SealedBox>;

export class SealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealError";
  }
}

export interface KeyPair {
  publicKey: string;
  privateKey: CryptoKey;
}

/** A new X25519 key pair. `extractable` only for keys that must be stored (the arbiter's). */
export async function generateKeyPair(extractable = false): Promise<KeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, extractable, ["deriveBits"])) as CryptoKeyPair;
  // Public keys are always exportable, whatever `extractable` says.
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { publicKey: toHex(raw), privateKey: pair.privateKey };
}

// PKCS#8 wrapper for a raw 32-byte X25519 private key (RFC 8410): WebCrypto imports private keys
// only as PKCS#8 or JWK, and JWK also needs the public half.
const X25519_PKCS8_PREFIX = "302e020100300506032b656e04220420";

/**
 * The same key pair every time for the same 32-byte seed. The app derives the seed from a wallet
 * signature, so a person gets their key back on any device by signing again.
 */
export async function keyPairFromSeed(seed: Uint8Array): Promise<KeyPair> {
  if (seed.length !== 32) throw new SealError("A key seed must be 32 bytes");
  const pkcs8 = fromHex(X25519_PKCS8_PREFIX + toHex(seed));
  // Imported extractable once, only to read the public half (JWK "x"); the returned key is not extractable.
  const readable = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, true, ["deriveBits"]);
  const jwk = await crypto.subtle.exportKey("jwk", readable);
  const publicKey = toHex(base64UrlToBytes(jwk.x!));
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, false, ["deriveBits"]);
  return { publicKey, privateKey };
}

function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function exportPrivateKey(key: CryptoKey): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key)));
}

export async function importPrivateKey(pkcs8Hex: string, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", fromHex(pkcs8Hex), { name: "X25519" }, extractable, ["deriveBits"]);
}

export async function seal(plaintext: Uint8Array | string, recipientPublicKey: string, context: string): Promise<SealedBox> {
  checkContext(context);
  const recipient = await importPublicKey(recipientPublicKey);
  const ephemeral = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const epk = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const key = await deriveKey(ephemeral.privateKey, recipient, epk, fromHex(recipientPublicKey), context);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  // Copy into a fresh ArrayBuffer-backed array: WebCrypto's types reject views over shared buffers.
  const bytes = typeof plaintext === "string" ? new TextEncoder().encode(plaintext) : new Uint8Array(plaintext);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(context) }, key, bytes));
  return { v: VERSION, alg: ALGORITHM, to: normalizeHex(recipientPublicKey), epk: toHex(epk), nonce: toHex(nonce), ct: toHex(ct) };
}

/** Opens a box. Throws SealError if the key, the context or any byte of the box is wrong. */
export async function open(box: SealedBox, privateKey: CryptoKey, context: string): Promise<Uint8Array> {
  checkContext(context);
  if (box.v !== VERSION || box.alg !== ALGORITHM) throw new SealError(`Unsupported box version ${box.v} / ${box.alg}`);
  const epk = fromHex(box.epk, 32, "epk");
  const nonce = fromHex(box.nonce, 12, "nonce");
  const ct = fromHex(box.ct);
  try {
    const key = await deriveKey(privateKey, await importPublicKey(box.epk), epk, fromHex(box.to, 32, "to"), context);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(context) }, key, ct));
  } catch (error) {
    if (error instanceof SealError) throw error;
    throw new SealError("Cannot open this box: wrong key, wrong context, or the box was changed");
  }
}

export async function openText(box: SealedBox, privateKey: CryptoKey, context: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await open(box, privateKey, context));
}

/** Seals the same plaintext to each named recipient (e.g. { arbiter, requester }). */
export async function sealFor(plaintext: Uint8Array | string, recipients: Record<string, string>, context: string): Promise<SealedBundle> {
  const bundle: SealedBundle = {};
  for (const [name, publicKey] of Object.entries(recipients)) bundle[name] = await seal(plaintext, publicKey, context);
  return bundle;
}

/** SHA-256 of a box's fields in a fixed order. This is what gets published or stored as the box's id. */
export async function boxHash(box: SealedBox): Promise<string> {
  const text = [box.v, box.alg, box.to, box.epk, box.nonce, box.ct].join("|");
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

// ---------------------------------------------------------------- helpers

async function deriveKey(privateKey: CryptoKey, publicKey: CryptoKey, epk: Uint8Array, recipient: Uint8Array, context: string): Promise<CryptoKey> {
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 256));
  // A low-order public key gives an all-zero secret; refuse it rather than encrypt with a known key.
  if (secret.every((byte) => byte === 0)) throw new SealError("Refusing an all-zero shared secret");
  const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const salt = new Uint8Array(64);
  salt.set(epk, 0);
  salt.set(recipient, 32);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode(LABEL + context) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function importPublicKey(hex: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", fromHex(hex, 32, "public key"), { name: "X25519" }, true, []);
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

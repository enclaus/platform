"use client";
// The person's sealing keys, all from one wallet signature:
//   v1 (X25519) and v2 (X-Wing) from the signature alone: kept only to open boxes sealed before v3.
//   v3 (X-Wing) from the signature plus a 32-byte secret this browser keeps (IndexedDB) and the person
//   backs up as a file (docs/plan-pq-v3.md, 1b option C). New data is sealed only to v3.
// Why: ordinary wallets sign deterministically, so v1/v2 can be rebuilt by anyone who recovers the
// wallet key (a future quantum computer, from the public key on chain). v3 cannot without the secret.
// Cost (accepted by the owner, 2026-12-15): the same wallet no longer gives the same keys on every
// device with nothing stored; a new device needs the backup file. The signature and keys live in this
// tab's memory only.
import type { Address, Hex } from "viem";
import { type KeyPair, type SealingBackup, type XWingKeyPair, newSealingSecret, parseSealingSecret, sealingBackup, sealingKeyFromSignature, sealingKeyMessage, sealingKeyV2FromSignature, sealingKeyV3FromSignature, sealingSecretToHex, sealingSignatureProblem } from "@enclaus/core";
import { readSealingSecret, writeSealingSecret } from "./sealing-secret-store";
import { walletFor } from "./wallet";

export interface SealingKeys {
  v1: KeyPair;
  v2: XWingKeyPair;
  /** Null until this browser has the wallet's sealing secret (created here or imported from the backup). */
  v3: XWingKeyPair | null;
}

/**
 * Sealing to the person's own key needs v3, and v3 needs a backed-up secret. The UI catches this and
 * shows the setup panel (components/SealingSecretPanel.tsx). "import": something already sealed to this
 * wallet does not open here, so only the backup file helps (a new secret would not open it).
 */
export type SealingSecretNeed = "missing" | "not-backed-up" | "import";

export class SealingSecretNeeded extends Error {
  readonly need: SealingSecretNeed;
  constructor(need: SealingSecretNeed) {
    super(need === "import"
      ? "What is sealed to you on this task does not open with your keys in this browser. If you set up your sealing secret on another device, import its backup file here."
      : need === "missing"
      ? "Set up your sealing secret first: what is sealed to you now needs it, so a broken wallet key alone cannot open it."
      : "Save your sealing secret's backup file first: without it you could not read your sealed tasks on another device.");
    this.need = need;
  }
}

interface Unlocked {
  signature: Hex;
  keys: SealingKeys;
  backedUp: boolean;
}

const cache = new Map<string, Unlocked>();

async function unlock(address: Address): Promise<Unlocked> {
  const id = address.toLowerCase();
  const cached = cache.get(id);
  if (cached) return cached;
  const { client, account } = await walletFor(address);
  const message = sealingKeyMessage(address);
  const signature = await client.signMessage({ account, message });
  // Smart accounts: the key must come out the same every time, so check the signature repeats.
  let problem = sealingSignatureProblem(signature);
  if (problem === "check-again") problem = sealingSignatureProblem(signature, await client.signMessage({ account, message }));
  if (problem) throw new Error(problem);
  const stored = await readSealingSecret(id).catch(() => null);
  const v3 = stored ? await sealingKeyV3FromSignature(signature, stored.secret) : null;
  if (v3 && stored && v3.keyId !== stored.keyId) throw new Error("The sealing secret stored in this browser does not match this wallet's signature. Import your backup file again.");
  const unlocked = { signature, keys: { v1: await sealingKeyFromSignature(signature), v2: await sealingKeyV2FromSignature(signature), v3 }, backedUp: stored?.backedUp ?? false };
  cache.set(id, unlocked);
  return unlocked;
}

/** Asks the wallet to sign once per tab, then returns the same key pairs. v3 is null without a secret. */
export async function unlockKey(address: Address): Promise<SealingKeys> {
  return (await unlock(address)).keys;
}

/** The v3 key to seal to (own copies, the key given to requesters). Throws SealingSecretNeeded otherwise. */
export async function ownSealingKey(address: Address): Promise<XWingKeyPair> {
  const unlocked = await unlock(address);
  if (!unlocked.keys.v3) throw new SealingSecretNeeded("missing");
  if (!unlocked.backedUp) throw new SealingSecretNeeded("not-backed-up");
  return unlocked.keys.v3;
}

/** Whether this browser holds a sealing secret for the wallet, without asking the wallet to sign. */
export async function sealingSecretStatus(address: Address): Promise<"none" | "not-backed-up" | "ready"> {
  const stored = await readSealingSecret(address).catch(() => null);
  return !stored ? "none" : stored.backedUp ? "ready" : "not-backed-up";
}

/** Makes a new secret, stores it (not yet backed up) and returns the backup file to download. Never replaces one. */
export async function createSealingSecret(address: Address): Promise<SealingBackup> {
  const unlocked = await unlock(address);
  if (await readSealingSecret(address)) throw new Error("This browser already has a sealing secret for this wallet. Download its backup instead.");
  const secret = newSealingSecret();
  const v3 = await sealingKeyV3FromSignature(unlocked.signature, secret);
  const createdAt = new Date();
  await writeSealingSecret({ address, secret, keyId: v3.keyId, backedUp: false, createdAt: createdAt.toISOString() });
  cache.set(address.toLowerCase(), { ...unlocked, keys: { ...unlocked.keys, v3 }, backedUp: false });
  return sealingBackup(address, secret, v3.keyId, createdAt);
}

/** The backup file for the secret already stored here (to download it again). */
export async function sealingBackupFile(address: Address): Promise<SealingBackup> {
  const stored = await readSealingSecret(address);
  if (!stored) throw new Error("This browser has no sealing secret for this wallet.");
  return sealingBackup(address, stored.secret, stored.keyId, new Date(stored.createdAt));
}

/** The person confirmed the backup file is saved: sealing to v3 is allowed from now on. */
export async function confirmSealingBackup(address: Address): Promise<void> {
  const stored = await readSealingSecret(address);
  if (!stored) throw new Error("This browser has no sealing secret for this wallet.");
  await writeSealingSecret({ ...stored, backedUp: true });
  const cached = cache.get(address.toLowerCase());
  if (cached) cache.set(address.toLowerCase(), { ...cached, backedUp: true });
}

/**
 * Imports a backup file (or 64 hex characters) on a new device. The file must be for this wallet and,
 * when it names a key id, give that key with this wallet's signature. Never replaces a different secret.
 */
export async function importSealingSecret(address: Address, text: string): Promise<void> {
  const secret = parseSealingSecret(text, address);
  const unlocked = await unlock(address);
  const v3 = await sealingKeyV3FromSignature(unlocked.signature, secret);
  let named: string | undefined;
  try {
    named = (JSON.parse(text) as Partial<SealingBackup>).keyId;
  } catch {
    named = undefined; // plain hex: nothing to compare
  }
  if (named && named !== v3.keyId) throw new Error("This backup does not give this wallet's key. Was it made with another wallet?");
  const stored = await readSealingSecret(address);
  if (stored && sealingSecretToHex(stored.secret) !== sealingSecretToHex(secret)) {
    throw new Error("This browser already has a different sealing secret for this wallet. Replacing it would lose what was sealed to it, so it is kept.");
  }
  await writeSealingSecret({ address, secret, keyId: v3.keyId, backedUp: true, createdAt: stored?.createdAt ?? new Date().toISOString() });
  cache.set(address.toLowerCase(), { ...unlocked, keys: { ...unlocked.keys, v3 }, backedUp: true });
}

/** The arbiter's sealing keys as /api/arbiter returns them. */
export interface ArbiterKeys {
  sealingPublicKey: string;
  sealingPublicKeyV2?: string | null;
}

/**
 * The arbiter key to seal to and our own: format v2 (X-Wing) only, as the app requires since
 * 2026-12-15, and our v3 key only. Throws SealingSecretNeeded when there is no backed-up v3 key.
 */
export async function sealingPlan(arbiter: ArbiterKeys, address: Address): Promise<{ arbiterKey: string; ownKey: string }> {
  if (!arbiter.sealingPublicKeyV2) throw new Error("The arbiter has no post-quantum (X-Wing) key, so nothing can be sealed to it now. Try again later.");
  const own = await ownSealingKey(address);
  return { arbiterKey: arbiter.sealingPublicKeyV2, ownKey: own.publicKey };
}

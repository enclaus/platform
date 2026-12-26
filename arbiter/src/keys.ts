// The arbiter's keys:
//   sealing key (X25519, format v1): requesters and workers seal tasks and exploits to it
//   sealing key v2 (X-Wing, hybrid post-quantum): the same job for format v2 boxes
//   signer key (secp256k1): signs verdicts, and later the escrow "attest" transaction
//   verdict key (ML-DSA-65, arbiter 0.6.0): a second, post-quantum signature on every verdict
// Today they are created once and kept in a local file with owner-only permissions.
// In the enclave (session 3.8) they are derived from the enclave's key service instead, so they
// never exist outside it. Keys are never logged or returned by any endpoint.

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Address, Hex } from "viem";
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type MlDsaKeyPair, type XWingKeyPair, exportPrivateKey, mlDsaKeyPairFromSeed, generateKeyPair, importPrivateKey, xwingKeyPairFromSeed } from "@enclaus/core";

export interface ArbiterKeys {
  sealingPublicKey: string;
  sealingPrivateKey: CryptoKey;
  /** Format v2 (X-Wing) sealing key. */
  sealingV2: XWingKeyPair;
  signer: PrivateKeyAccount;
  /** ML-DSA-65 verdict key (post-quantum signature next to EIP-712). */
  verdictPq: MlDsaKeyPair;
}

interface StoredKeys {
  v: 1;
  sealingPublicKey: string;
  sealingPkcs8: string;
  signerKey: Hex;
  /** 32-byte X-Wing seed, hex. Added on first start of a v2 arbiter if the file predates it. */
  xwingSeed?: string;
  /** 32-byte ML-DSA seed, hex. Added on first start of a 0.6.0 arbiter if the file predates it. */
  mldsaSeed?: string;
}

/** Loads the keys from `file`, or creates and saves them on first start. */
export async function loadOrCreateKeys(file: string): Promise<{ keys: ArbiterKeys; created: boolean }> {
  if (existsSync(file)) {
    const stored = JSON.parse(await readFile(file, "utf8")) as StoredKeys;
    if (stored.v !== 1) throw new Error(`Unsupported key file version in ${file}`);
    if (!stored.xwingSeed || !stored.mldsaSeed) {
      stored.xwingSeed ??= Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
      stored.mldsaSeed ??= Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
      await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
    }
    return {
      created: false,
      keys: {
        sealingPublicKey: stored.sealingPublicKey,
        sealingPrivateKey: await importPrivateKey(stored.sealingPkcs8),
        sealingV2: await xwingKeyPairFromSeed(Buffer.from(stored.xwingSeed, "hex")),
        signer: privateKeyToAccount(stored.signerKey),
        verdictPq: mlDsaKeyPairFromSeed(Buffer.from(stored.mldsaSeed, "hex")),
      },
    };
  }
  const sealing = await generateKeyPair(true);
  const signerKey = generatePrivateKey();
  const xwingSeed = crypto.getRandomValues(new Uint8Array(32));
  const mldsaSeed = crypto.getRandomValues(new Uint8Array(32));
  const stored: StoredKeys = { v: 1, sealingPublicKey: sealing.publicKey, sealingPkcs8: await exportPrivateKey(sealing.privateKey), signerKey, xwingSeed: Buffer.from(xwingSeed).toString("hex"), mldsaSeed: Buffer.from(mldsaSeed).toString("hex") };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {}); // no-op on Windows
  // Re-import as non-extractable so the running process cannot export it again.
  return {
    created: true,
    keys: { sealingPublicKey: sealing.publicKey, sealingPrivateKey: await importPrivateKey(stored.sealingPkcs8), sealingV2: await xwingKeyPairFromSeed(xwingSeed), signer: privateKeyToAccount(signerKey), verdictPq: mlDsaKeyPairFromSeed(mldsaSeed) },
  };
}

export function signerAddress(keys: ArbiterKeys): Address {
  return keys.signer.address;
}

// The arbiter's two keys:
//   sealing key (X25519): requesters and workers seal tasks and exploits to it
//   signer key (secp256k1): signs verdicts, and later the escrow "attest" transaction
// Today they are created once and kept in a local file with owner-only permissions.
// In the enclave (session 3.8) they are derived from the enclave's key service instead, so they
// never exist outside it. Keys are never logged or returned by any endpoint.

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Address, Hex } from "viem";
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { exportPrivateKey, generateKeyPair, importPrivateKey } from "@enclaus/core";

export interface ArbiterKeys {
  sealingPublicKey: string;
  sealingPrivateKey: CryptoKey;
  signer: PrivateKeyAccount;
}

interface StoredKeys {
  v: 1;
  sealingPublicKey: string;
  sealingPkcs8: string;
  signerKey: Hex;
}

/** Loads the keys from `file`, or creates and saves them on first start. */
export async function loadOrCreateKeys(file: string): Promise<{ keys: ArbiterKeys; created: boolean }> {
  if (existsSync(file)) {
    const stored = JSON.parse(await readFile(file, "utf8")) as StoredKeys;
    if (stored.v !== 1) throw new Error(`Unsupported key file version in ${file}`);
    return {
      created: false,
      keys: {
        sealingPublicKey: stored.sealingPublicKey,
        sealingPrivateKey: await importPrivateKey(stored.sealingPkcs8),
        signer: privateKeyToAccount(stored.signerKey),
      },
    };
  }
  const sealing = await generateKeyPair(true);
  const signerKey = generatePrivateKey();
  const stored: StoredKeys = { v: 1, sealingPublicKey: sealing.publicKey, sealingPkcs8: await exportPrivateKey(sealing.privateKey), signerKey };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {}); // no-op on Windows
  // Re-import as non-extractable so the running process cannot export it again.
  return {
    created: true,
    keys: { sealingPublicKey: sealing.publicKey, sealingPrivateKey: await importPrivateKey(stored.sealingPkcs8), signer: privateKeyToAccount(signerKey) },
  };
}

export function signerAddress(keys: ArbiterKeys): Address {
  return keys.signer.address;
}

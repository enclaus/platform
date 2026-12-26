// The arbiter inside an Intel TDX enclave (Phala Cloud, dstack).
//
// Keys: both keys are derived from dstack's key service for this app, so they exist only inside
// the enclave, never on disk, and come back the same after a restart (the enclave is stopped when
// idle and started for each task). Changing the app's code changes the published compose hash,
// which verifiers check; it does not change the keys. Known limit: whoever controls the Phala app
// (us) could deploy a different build to it, and that build would get the same keys (binding the
// key path to the compose hash would not help: the build chooses the path). Upgrades are visible
// to anyone who checks the attestation's compose hash; making them public by rule needs dstack's
// on-chain KMS (a follow-up).
//
// Quote: one TDX quote whose report data is reportDataOf(keys), i.e. it binds all public keys (the
// v1 X25519 key, the v2 X-Wing key, the signer and, since 0.6.0, the ML-DSA-65 verdict key). A
// verifier checks Intel's signature on the quote, that its report data equals that hash, and that
// the event log's compose hash is the published one. The quote is the same for the life of the
// keys, so it is fetched once at start.
//
// Uses the dstack guest API v0 (getKey + getQuote): its quote + event log format is the one Intel's
// DCAP verifiers and Phala's verifier read. Keys from v0 and v1 differ, so never switch silently.

import { DstackClientV0 } from "@phala/dstack-sdk";
import { hexToBytes, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keyPairFromSeed, mlDsaKeyPairFromSeed, reportDataOf, xwingKeyPairFromSeed } from "@enclaus/core";
import type { ArbiterKeys } from "./keys.ts";

/** Domain-separated key paths. Changing them changes the arbiter's keys. */
const SIGNER_PATH = "enclaus/arbiter/signer/v1";
const SEALING_PATH = "enclaus/arbiter/sealing/v1";
const SEALING_V2_PATH = "enclaus/arbiter/sealing/v2";
const VERDICT_PQ_PATH = "enclaus/arbiter/verdict-mldsa/v1";

export interface EnclaveQuote {
  /** TDX quote, hex without 0x. */
  quote: string;
  /** dstack's runtime event log (JSON text); its "compose-hash" event names the deployed setup. */
  eventLog: string;
  /** The deployed app-compose document, verbatim; sha256 of it is the compose hash. */
  appCompose: string;
  composeHash: string;
  appId: string;
}

export async function enclaveKeysAndQuote(client = new DstackClientV0()): Promise<{ keys: ArbiterKeys; quote: EnclaveQuote }> {
  const signerKey = (await client.getKey(SIGNER_PATH, "signer", "secp256k1")).key;
  const sealingSeed = (await client.getKey(SEALING_PATH, "sealing", "secp256k1")).key;
  const xwingSeed = (await client.getKey(SEALING_V2_PATH, "sealing-v2", "secp256k1")).key;
  const mldsaSeed = (await client.getKey(VERDICT_PQ_PATH, "verdict-mldsa", "secp256k1")).key;
  if (signerKey.length !== 32 || sealingSeed.length !== 32 || xwingSeed.length !== 32 || mldsaSeed.length !== 32) throw new Error("dstack returned a key that is not 32 bytes");
  const signer = privateKeyToAccount(toHex(signerKey));
  const sealing = await keyPairFromSeed(sealingSeed);
  // X-Wing's secret key is its seed, so the key pair keeps a copy; only the raw dstack buffer is wiped.
  const sealingV2 = await xwingKeyPairFromSeed(new Uint8Array(xwingSeed));
  // ML-DSA expands the seed into its own secret key; the raw seed buffer is wiped below.
  const verdictPq = mlDsaKeyPairFromSeed(new Uint8Array(mldsaSeed));
  // Drop the raw bytes now: from here on only the non-extractable CryptoKey and the account hold them.
  signerKey.fill(0);
  sealingSeed.fill(0);
  xwingSeed.fill(0);
  mldsaSeed.fill(0);

  const reportData = hexToBytes(reportDataOf(sealing.publicKey, signer.address, sealingV2.publicKey, verdictPq.publicKey));
  const quoted = await client.getQuote(reportData);
  const info = await client.info();
  return {
    keys: { sealingPublicKey: sealing.publicKey, sealingPrivateKey: sealing.privateKey, sealingV2, signer, verdictPq },
    quote: {
      quote: String(quoted.quote).replace(/^0x/, ""),
      eventLog: quoted.event_log,
      appCompose: info.tcb_info.app_compose,
      composeHash: String(info.compose_hash).replace(/^0x/, ""),
      appId: String(info.app_id),
    },
  };
}

// Starts the arbiter.
//   ARBITER_PORT       default 8080
//   ARBITER_KEY_FILE   default ./.data/arbiter-keys.json (in Docker: /data/arbiter-keys.json on a volume)
//   ARBITER_RPC_URL    optional, for tasks on deployed contracts
//   ARBITER_CHAIN_RPC_URL  Robinhood Chain RPC for settlement (attest + release); without it /attest is off
//   ARBITER_TOKEN      optional; when set, /check and /attest need "Authorization: Bearer <token>"
//   ARBITER_MODE       SIMULATED (keys in ARBITER_KEY_FILE) or TDX (keys and quote from the dstack
//                      enclave; needs /var/run/dstack.sock, see arbiter/enclave/docker-compose.yml)

import path from "node:path";
import { type EnclaveQuote, enclaveKeysAndQuote } from "./enclave.ts";
import { type ArbiterKeys, loadOrCreateKeys } from "./keys.ts";
import { SettlementStore } from "./settle.ts";
import { ARBITER_VERSION, createArbiterService } from "./service.ts";

const port = Number(process.env.ARBITER_PORT ?? 8080);
const keyFile = process.env.ARBITER_KEY_FILE ?? new URL("../.data/arbiter-keys.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const mode = process.env.ARBITER_MODE ?? "SIMULATED";
if (mode !== "SIMULATED" && mode !== "TDX") throw new Error("ARBITER_MODE must be SIMULATED or TDX");

let keys: ArbiterKeys;
let quote: EnclaveQuote | undefined;
let keySource: string;
if (mode === "TDX") {
  ({ keys, quote } = await enclaveKeysAndQuote());
  keySource = `derived in the enclave, compose hash ${quote.composeHash}`;
} else {
  const loaded = await loadOrCreateKeys(keyFile);
  keys = loaded.keys;
  keySource = loaded.created ? "created" : "loaded";
}
// The settlement record (which verdicts may pay) lives next to the key file: in the enclave that is
// the app's own encrypted volume.
const settlements = new SettlementStore(path.join(path.dirname(keyFile), "settlements.json"));
const server = createArbiterService({ keys, mode, quote, rpcUrl: process.env.ARBITER_RPC_URL || undefined, settlements, chainRpcUrl: process.env.ARBITER_CHAIN_RPC_URL || undefined, accessToken: process.env.ARBITER_TOKEN || undefined });
server.listen(port, () => {
  console.log(`arbiter ${ARBITER_VERSION} ${mode} on :${port}; signer ${keys.signer.address}; keys ${keySource}; access token ${process.env.ARBITER_TOKEN ? "on" : "off"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));

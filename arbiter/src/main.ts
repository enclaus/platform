// Starts the arbiter.
//   ARBITER_PORT       default 8080
//   ARBITER_KEY_FILE   default ./.data/arbiter-keys.json (in Docker: /data/arbiter-keys.json on a volume)
//   ARBITER_RPC_URL    optional, for tasks on deployed contracts
//   ARBITER_CHAIN_RPC_URL  Robinhood Chain RPC for settlement (attest + release); without it /attest is off
//   ARBITER_TOKEN      optional; when set, /check and /attest need "Authorization: Bearer <token>"
//   ARBITER_MODE       SIMULATED (only value until session 3.8)

import path from "node:path";
import { loadOrCreateKeys } from "./keys.ts";
import { SettlementStore } from "./settle.ts";
import { ARBITER_VERSION, createArbiterService } from "./service.ts";

const port = Number(process.env.ARBITER_PORT ?? 8080);
const keyFile = process.env.ARBITER_KEY_FILE ?? new URL("../.data/arbiter-keys.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
if ((process.env.ARBITER_MODE ?? "SIMULATED") !== "SIMULATED") {
  throw new Error("Only SIMULATED mode exists until the enclave build (session 3.8)");
}

const { keys, created } = await loadOrCreateKeys(keyFile);
const settlements = new SettlementStore(path.join(path.dirname(keyFile), "settlements.json"));
const server = createArbiterService({ keys, mode: "SIMULATED", rpcUrl: process.env.ARBITER_RPC_URL || undefined, settlements, chainRpcUrl: process.env.ARBITER_CHAIN_RPC_URL || undefined, accessToken: process.env.ARBITER_TOKEN || undefined });
server.listen(port, () => {
  console.log(`arbiter ${ARBITER_VERSION} SIMULATED on :${port}; signer ${keys.signer.address}; keys ${created ? "created" : "loaded"}; access token ${process.env.ARBITER_TOKEN ? "on" : "off"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));

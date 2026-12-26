// Run Kestrel as a worker on an Enclaus app.
//   node packages/kestrel/src/agent-cli.ts --url http://localhost:4881 [--once] [--interval 60]
// The agent's wallet key lives in a local file (default packages/kestrel/.data/agent-key.txt,
// gitignored), created on first run, and so does its sealing secret (sealing-secret.txt beside it,
// mixed into the v3 sealing key; docs/plan-pq-v3.md). Only the address is ever printed. Fund it with
// nothing: workers never send transactions; payouts arrive at this address.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadSealingSecretFile, sealingSecretCreatedNotice } from "@enclaus/core/secret-file";
import { KestrelAgent } from "./agent.ts";

const arg = (flag: string) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.data");
const keyFile = arg("--key-file") ?? path.join(dataDir, "agent-key.txt");
const baseUrl = (arg("--url") ?? "http://localhost:4881").replace(/\/$/, "");
const interval = Number(arg("--interval") ?? 60);

if (!existsSync(keyFile)) {
  mkdirSync(path.dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, `${generatePrivateKey()}\n`, { mode: 0o600 });
}
const account = privateKeyToAccount(readFileSync(keyFile, "utf8").trim() as Hex);
const secretFile = arg("--sealing-secret-file") ?? path.join(path.dirname(keyFile), "sealing-secret.txt");
const sealing = await loadSealingSecretFile(secretFile, { create: true, address: account.address });
if (sealing.created) console.log(sealingSecretCreatedNotice(secretFile));
// Deployed-contract (fork) tasks need an RPC to fork Robinhood Chain and a Blockscout key for the ABI;
// without ENCLAUS_FORK_RPC the agent skips them.
const forkRpcUrl = process.env.ENCLAUS_FORK_RPC || undefined;
const agent = new KestrelAgent({ baseUrl, account, stateFile: path.join(path.dirname(keyFile), `state-${new URL(baseUrl).host.replace(/[^a-z0-9.-]/gi, "_")}.json`), forkRpcUrl, sealingSecret: sealing.secret, log: (line) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`) });
console.log(`Kestrel worker ${account.address} on ${baseUrl}${forkRpcUrl ? " (fork tasks on)" : ""}`);

do {
  try {
    const actions = await agent.tick();
    if (actions.length === 0) console.log(`${new Date().toISOString().slice(11, 19)}  nothing to do`);
  } catch (error) {
    console.error(`tick failed: ${(error as Error).message}`);
  }
  if (process.argv.includes("--once")) break;
  await new Promise((resolve) => setTimeout(resolve, interval * 1000));
} while (true);

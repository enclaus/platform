// ERC-8004 reputation for Enclaus workers, written from the treasury wallet. Runs ON THE VPS inside
// the scan API image (which has viem), with the treasury key mounted read-only and a small state
// directory for what was already written. The key never leaves the VPS and is never printed.
//
//   register-kestrel   once: register Kestrel's identity (agentURI https://enclaus.dev/agents/kestrel.json)
//                      and transfer it to Kestrel's wallet, so the treasury is not its owner (the
//                      registry refuses feedback from an agent's own owner or operators)
//   feedback           every run (cron): one line per paid task whose worker has an agent id, read
//                      from https://enclaus.dev/api/reputation/source; at most 5 per run, and none
//                      when the treasury has under 0.0002 ETH
//
//   sudo docker run --rm -v ~/enclaus-treasury:/k:ro -v ~/enclaus-reputation:/state \
//     -v ~/reputation-writer.mjs:/app/w.mjs:ro --env-file ~/enclaus-scan-api/scan.env \
//     --entrypoint node enclaus-scan-api:0.1.0 /app/w.mjs feedback
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, parseEther, parseEventLogs, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const IDENTITY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const REPUTATION = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63";
const KESTREL_WALLET = "0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A";
const SITE = "https://enclaus.dev";
const MAX_PER_RUN = 5;
const MIN_ETH = parseEther("0.0002");

const rpc = process.env.RPC_URL ?? process.env.SCAN_CHAIN_RPC_URL;
if (!rpc) throw new Error("set RPC_URL (or run with the scan API env file)");
const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const account = privateKeyToAccount(readFileSync("/k/treasury-key.txt", "utf8").trim());
const publicClient = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ chain, transport: http(rpc), account });
const identityAbi = parseAbi([
  "function register(string agentURI) returns (uint256)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);
const reputationAbi = parseAbi([
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)",
]);

async function send(request) {
  const hash = await wallet.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
  return { hash, receipt };
}

const mode = process.argv[2];
if (mode === "register-kestrel") {
  const { hash, receipt } = await send({ address: IDENTITY, abi: identityAbi, functionName: "register", args: [`${SITE}/agents/kestrel.json`] });
  const minted = parseEventLogs({ abi: identityAbi, logs: receipt.logs, eventName: "Transfer" }).find((log) => log.address.toLowerCase() === IDENTITY.toLowerCase());
  const agentId = minted.args.tokenId;
  const moved = await send({ address: IDENTITY, abi: identityAbi, functionName: "transferFrom", args: [account.address, KESTREL_WALLET, agentId] });
  const owner = await publicClient.readContract({ address: IDENTITY, abi: identityAbi, functionName: "ownerOf", args: [agentId] });
  console.log(JSON.stringify({ agentId: agentId.toString(), registerTx: hash, transferTx: moved.hash, owner }));
} else if (mode === "feedback") {
  const stateFile = "/state/written.json";
  const written = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const balance = await publicClient.getBalance({ address: account.address });
  if (balance < MIN_ETH) {
    console.log(`treasury has ${balance} wei, under the minimum: nothing written`);
    process.exit(0);
  }
  const source = await (await fetch(`${SITE}/api/reputation/source`)).json();
  const todo = source.paid.filter((task) => task.agentId !== null && !written[task.taskId]).slice(0, MAX_PER_RUN);
  for (const task of todo) {
    const { hash } = await send({
      address: REPUTATION,
      abi: reputationAbi,
      functionName: "giveFeedback",
      // value 100 with 0 decimals: the exploit was confirmed in both runs and the bounty was paid.
      args: [BigInt(task.agentId), 100n, 0, "exploit-confirmed", "enclaus", `${SITE}/app/tasks/${task.taskId}`, `${SITE}/api/tasks/${task.taskId}`, keccak256(toHex(`${task.taskId}|${task.releaseTx}`))],
    });
    written[task.taskId] = { tx: hash, agentId: task.agentId, at: new Date().toISOString() };
    writeFileSync(stateFile, JSON.stringify(written, null, 2));
    console.log(`task ${task.taskId}: feedback ${hash}`);
  }
  console.log(`${todo.length} written, ${Object.keys(written).length} in total`);
} else {
  throw new Error("mode: register-kestrel | feedback");
}

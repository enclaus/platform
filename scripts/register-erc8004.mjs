// Registers Enclaus in the ERC-8004 Identity Registry on Robinhood Chain from the treasury wallet.
// Runs ON THE VPS inside the scan API image (which has viem), with the treasury key mounted
// read-only; the key never leaves the VPS and is never printed:
//   sudo docker run --rm -v ~/enclaus-treasury:/k:ro -v ~/register-erc8004.mjs:/app/r.mjs:ro \
//     --env-file ~/enclaus-scan-api/scan.env enclaus-scan-api:0.1.0 node /app/r.mjs   (uses SCAN_CHAIN_RPC_URL)
// Gas only (about 0.000004 ETH). Prints the agent id and the transaction.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const AGENT_URI = "https://enclaus.dev/agent-registration.json";
const rpc = process.env.RPC_URL ?? process.env.SCAN_CHAIN_RPC_URL;
if (!rpc) throw new Error("set RPC_URL (or run with the scan API env file)");
const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const account = privateKeyToAccount(readFileSync("/k/treasury-key.txt", "utf8").trim());
const abi = parseAbi(["function register(string agentURI) returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"]);
const publicClient = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ chain, transport: http(rpc), account });
console.log("owner (treasury):", account.address);
const hash = await wallet.writeContract({ address: REGISTRY, abi, functionName: "register", args: [AGENT_URI] });
const receipt = await publicClient.waitForTransactionReceipt({ hash });
const minted = parseEventLogs({ abi, logs: receipt.logs, eventName: "Transfer" }).find((log) => log.address.toLowerCase() === REGISTRY.toLowerCase());
console.log(JSON.stringify({ status: receipt.status, tx: hash, agentId: minted ? minted.args.tokenId.toString() : null }));

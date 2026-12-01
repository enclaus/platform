// Writes one ERC-8004 reputation line per paid task to the worker's agent identity, from the
// reputation writer wallet (key: REPUTATION_WRITER_KEY, a Worker secret; the wallet holds only a
// little ETH for gas, never USDG). Run by the scheduled handler every 5 minutes; at most 3 lines per
// run, nothing when the wallet is under 0.00005 ETH (the alerts report low gas), never twice per task.

import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, parseEther, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Db } from "./db";
import type { Env } from "./enclave";
import { REPUTATION_REGISTRY, WORKER_AGENT_IDS } from "./agent-registration";

const SITE = "https://enclaus.dev";
const MAX_PER_RUN = 3;
const MIN_GAS = parseEther("0.00005");
const ABI = parseAbi(["function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)"]);

export interface PaidTask {
  id: string;
  worker: string;
  release_tx: string;
}

/** Paid tasks whose worker has a known agent id and no line yet. Pure on its inputs, for tests. */
export function pendingLines(paid: PaidTask[], written: Set<string>, agentIds: Record<string, number>): { task: PaidTask; agentId: number }[] {
  return paid
    .filter((task) => !written.has(task.id) && agentIds[task.worker.toLowerCase()] !== undefined)
    .map((task) => ({ task, agentId: agentIds[task.worker.toLowerCase()] }));
}

export async function writeReputation(env: Env, db: Db): Promise<string> {
  const key = typeof env.REPUTATION_WRITER_KEY === "string" ? env.REPUTATION_WRITER_KEY.trim() : "";
  const rpc = typeof env.CHAIN_RPC_URL === "string" ? env.CHAIN_RPC_URL : "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !rpc) return "writer not configured";

  const paid = (await db.prepare("SELECT id, worker, release_tx FROM tasks WHERE state = 'paid' AND worker IS NOT NULL AND release_tx IS NOT NULL ORDER BY updated_at").all<PaidTask>()).results;
  const written = new Set((await db.prepare("SELECT task_id FROM reputation_lines").all<{ task_id: string }>()).results.map((row) => row.task_id));
  const todo = pendingLines(paid, written, WORKER_AGENT_IDS).slice(0, MAX_PER_RUN);
  if (todo.length === 0) return "nothing to write";

  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const account = privateKeyToAccount(key as `0x${string}`);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  if ((await publicClient.getBalance({ address: account.address })) < MIN_GAS) return "writer wallet low on gas: nothing written";
  const wallet = createWalletClient({ chain, transport: http(rpc), account });

  let done = 0;
  for (const { task, agentId } of todo) {
    // Value 100, 0 decimals: the exploit was confirmed in both runs and the bounty was paid.
    const hash = await wallet.writeContract({
      address: REPUTATION_REGISTRY,
      abi: ABI,
      functionName: "giveFeedback",
      args: [BigInt(agentId), 100n, 0, "exploit-confirmed", "enclaus", `${SITE}/app/tasks/${task.id}`, `${SITE}/api/tasks/${task.id}`, keccak256(toHex(`${task.id}|${task.release_tx}`))],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") return `line for ${task.id} reverted (${hash}); ${done} written`;
    await db.prepare("INSERT INTO reputation_lines (task_id, agent_id, client, tx, at) VALUES (?, ?, ?, ?, ?)").bind(task.id, agentId, account.address, hash, Math.floor(Date.now() / 1000)).run();
    done++;
  }
  return `${done} line(s) written`;
}

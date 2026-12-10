// One-off: proves fork-mode tasks against the REAL Robinhood Chain, on the QHooks launch hook.
// Forks the chain at a pinned block through a counting proxy with a hard cap (the Alchemy key is
// pay-as-you-go), reads the hook's live Uniswap v4 position liquidity the way the arbiter would, and
// runs checkTask with an empty exploit: the liquidity must read non-zero and the verdict must be
// condition-false (no false positive). $0 on chain; only RPC reads.
//
//   ENCLAUS_FORK_RPC_FILE=/path/to/rpc.env node scripts/qhooks-fork-check.ts [--cap 500]
//
// RPC: FORK_RPC_URL, or RPC_URL read at run time from the file named by ENCLAUS_FORK_RPC_FILE.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { type Address, createPublicClient, defineChain, http, parseAbi } from "viem";
import { v4PositionLiquiditySlot } from "@enclaus/core";
import { checkTask } from "@enclaus/runner";

const HOOK: Address = "0x023623568f41c032EC2f4bBa368DBAFC123160CC"; // QSimpleLaunch on Robinhood Chain
const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951"; // chain() for id 4663
const TICK_SPACING = 200n;
const MAX_TICK = 887272n;
const maxUsable = Number((MAX_TICK / TICK_SPACING) * TICK_SPACING);
const minUsable = -maxUsable;
const PIN_BACK = 5n;

const capIndex = process.argv.indexOf("--cap");
const CAP = capIndex >= 0 ? Number(process.argv[capIndex + 1]) : 500;
const RPC_FILE = process.env.ENCLAUS_FORK_RPC_FILE;
const upstream = process.env.FORK_RPC_URL ?? (RPC_FILE ? readFileSync(RPC_FILE, "utf8").match(/^RPC_URL\s*=\s*"?([^"\r\n]+)/m)?.[1] : undefined);
if (!upstream) throw new Error("Set FORK_RPC_URL, or ENCLAUS_FORK_RPC_FILE to a file containing RPC_URL=...");

// ---------------------------------------------------------------- counting proxy with a hard cap
let used = 0;
const proxy = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  let calls = 1;
  try {
    const parsed = JSON.parse(body);
    calls = Array.isArray(parsed) ? parsed.length : 1;
  } catch {}
  if (used + calls > CAP) {
    res.writeHead(429, { "content-type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: `enclaus cap of ${CAP} requests reached` } }));
  }
  used += calls;
  try {
    const reply = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(await reply.text());
  } catch {
    res.writeHead(502).end();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

const chain = defineChain({ id: 4663, name: "robinhood", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [proxyUrl] } } });
const pub = createPublicClient({ chain, transport: http(proxyUrl) });

try {
  const latest = await pub.getBlockNumber();
  const block = latest - PIN_BACK;
  console.log(`latest block ${latest}, pinning ${block}`);

  const code = await pub.getCode({ address: HOOK, blockNumber: block });
  if (!code || code === "0x") throw new Error("no code at the hook address");
  console.log(`hook code: ${(code.length - 2) / 2} bytes`);

  // Find a launched pool: the most recent Launched(poolId indexed, token indexed, creator indexed, ...).
  const launched = parseAbi(["event Launched(bytes32 indexed poolId, address indexed token, address indexed creator, address quote, string name, string symbol, string meta, uint8 style, address blocks, int24 startTick, int24 targetTick, uint256 supply, uint24 fee)"]);
  const logs = await pub.getLogs({ address: HOOK, event: launched[0], fromBlock: 0n, toBlock: block });
  console.log(`launched pools found: ${logs.length}`);
  if (logs.length === 0) throw new Error("no Launched events: cannot read a real position");

  const poolAbi = parseAbi(["function launchOf(bytes32 id) view returns ((address token, int24 startTick, int24 targetTick, uint24 fee, bool tokenIs0, bool bonded, address blocks, address creator, address payout))"]);
  const extsloadAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

  // Pick the pool whose single-sided position holds the most liquidity.
  let best: { poolId: `0x${string}`; token: Address; lower: number; upper: number; liquidity: bigint; slot: `0x${string}` } | null = null;
  for (const log of logs.slice(-12)) {
    const poolId = log.topics[1] as `0x${string}`;
    const pool = await pub.readContract({ address: HOOK, abi: poolAbi, functionName: "launchOf", args: [poolId], blockNumber: block });
    const [lower, upper] = pool.tokenIs0 ? [pool.startTick, maxUsable] : [minUsable, pool.startTick];
    const slot = v4PositionLiquiditySlot(poolId, HOOK, lower, upper);
    const raw = await pub.readContract({ address: POOL_MANAGER, abi: extsloadAbi, functionName: "extsload", args: [slot], blockNumber: block });
    const liquidity = BigInt(raw);
    if (!best || liquidity > best.liquidity) best = { poolId, token: pool.token, lower, upper, liquidity, slot };
  }
  if (!best) throw new Error("no pool read");
  console.log(`chosen pool ${best.poolId} token ${best.token}`);
  console.log(`  ticks [${best.lower}, ${best.upper}], position liquidity = ${best.liquidity}`);
  if (best.liquidity === 0n) throw new Error("the chosen pool's hook position has 0 liquidity: pick another block or pool");

  // Run the real check: empty exploit, target-loses on the hook's v4 position. Expect condition-false.
  const emptyExploit = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
  console.log(`\nrunning checkTask (fork at block ${block}, two runs)…`);
  const verdict = await checkTask({
    target: { kind: "fork", rpcUrl: proxyUrl, blockNumber: block, address: HOOK },
    condition: { template: "target-loses", measure: { kind: "view", address: POOL_MANAGER, signature: "extsload(bytes32)", args: [best.slot] } },
    exploitSource: emptyExploit,
  });
  console.log(`verdict: ${verdict.outcome} — ${verdict.message}`);
  console.log(`runs: ${verdict.runs.map((r) => `start=${(r.before as { value: bigint }).value} end=${(r.after as { value: bigint }).value} validStart=${r.validStart} true=${r.conditionTrue}`).join(" | ")}`);

  const ok = verdict.outcome === "condition-false" && verdict.runs.length === 2 && verdict.runs.every((r) => (r.before as { value: bigint }).value === best!.liquidity && !r.conditionTrue);
  console.log(`\n${ok ? "PASS" : "FAIL"}: fork reads the live position and an empty exploit leaves it unchanged (no false positive).`);
  console.log(`RPC requests used: ${used} of ${CAP}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  proxy.close();
}

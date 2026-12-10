// Proves the LIVE enclave arbiter's deployed-contract (fork) path end to end, no money, no Bull:
// reads a QHooks pool with real liquidity, seals a fork task (target-loses on that v4 position) and an
// empty exploit to the arbiter's key, POSTs /check with the access token, and checks the signed
// verdict is condition-false (no false positive). The arbiter forks Robinhood Chain via ARBITER_RPC_URL.
//   Set ARBITER_TOKEN and ENCLAUS_FORK_RPC_FILE in the environment, then:
//   node scripts/arbiter-fork-e2e.ts <arbiter url>
import { readFileSync } from "node:fs";
import { type Address, createPublicClient, http, parseAbi } from "viem";
import { type TaskTerms, generateKeyPair, generateXWingKeyPair, openAnyText, randomSalt, sealTo, v4PositionLiquiditySlot, verdictFromJson, verifyVerdict } from "../packages/core/src/index.ts";

const base = (process.argv[2] ?? "").replace(/\/$/, "");
if (!base) throw new Error("usage: node scripts/arbiter-fork-e2e.ts <arbiter url>");
const HOOK: Address = "0x023623568f41c032EC2f4bBa368DBAFC123160CC";
const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const maxUsable = Number((887272n / 200n) * 200n);
const RPC_FILE = process.env.ENCLAUS_FORK_RPC_FILE;
const rpc = process.env.FORK_RPC_URL ?? (RPC_FILE ? readFileSync(RPC_FILE, "utf8").match(/^RPC_URL\s*=\s*"?([^"\r\n]+)/m)?.[1] : undefined);
if (!rpc) throw new Error("Set FORK_RPC_URL or ENCLAUS_FORK_RPC_FILE (to read a recent block and pool)");

const pub = createPublicClient({ transport: http(rpc) });
const block = (await pub.getBlockNumber()) - 5n;
const launched = parseAbi(["event Launched(bytes32 indexed poolId, address indexed token, address indexed creator, address quote, string name, string symbol, string meta, uint8 style, address blocks, int24 startTick, int24 targetTick, uint256 supply, uint24 fee)"]);
const logs = await pub.getLogs({ address: HOOK, event: launched[0], fromBlock: 0n, toBlock: block });
const poolAbi = parseAbi(["function launchOf(bytes32 id) view returns ((address token, int24 startTick, int24 targetTick, uint24 fee, bool tokenIs0, bool bonded, address blocks, address creator, address payout))"]);
const extsloadAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
let chosen: { slot: `0x${string}`; liquidity: bigint; poolId: `0x${string}` } | null = null;
for (const log of logs.slice(-12)) {
  const poolId = log.topics[1] as `0x${string}`;
  const pool = await pub.readContract({ address: HOOK, abi: poolAbi, functionName: "launchOf", args: [poolId], blockNumber: block });
  const [lower, upper] = pool.tokenIs0 ? [pool.startTick, maxUsable] : [-maxUsable, pool.startTick];
  const slot = v4PositionLiquiditySlot(poolId, HOOK, lower, upper);
  const liquidity = BigInt(await pub.readContract({ address: POOL_MANAGER, abi: extsloadAbi, functionName: "extsload", args: [slot], blockNumber: block }));
  if (!chosen || liquidity > chosen.liquidity) chosen = { slot, liquidity, poolId };
}
if (!chosen || chosen.liquidity === 0n) throw new Error("no pool with liquidity found");
console.log(`block ${block}, pool ${chosen.poolId}, position liquidity ${chosen.liquidity}`);

const attestation = await (await fetch(`${base}/attestation`)).json();
console.log(`arbiter ${attestation.version} mode=${attestation.mode} signer=${attestation.signer}`);
const v2 = Boolean(attestation.sealingPublicKeyV2);
const requester = { v1: await generateKeyPair(), v2: await generateXWingKeyPair() };
const arbiterKey: string = v2 ? attestation.sealingPublicKeyV2 : attestation.sealingPublicKey;
const requesterKey = v2 ? requester.v2.publicKey : requester.v1.publicKey;

const taskId = `fork-e2e-${Date.now().toString(36)}`;
const terms: TaskTerms = {
  v: 1,
  taskId,
  target: { kind: "fork", address: HOOK, blockNumber: block.toString() },
  condition: { template: "target-loses", measure: { kind: "view", address: POOL_MANAGER, signature: "extsload(bytes32)", args: [chosen.slot] } },
  bountyUsdg: "50",
  maxAttempts: 1,
  requesterKey,
  salt: randomSalt(),
};
const emptyExploit = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
const started = Date.now();
const response = await fetch(`${base}/check`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(process.env.ARBITER_TOKEN ? { authorization: `Bearer ${process.env.ARBITER_TOKEN}` } : {}) },
  body: JSON.stringify({
    taskId,
    attempt: 1,
    terms: await sealTo(JSON.stringify(terms), arbiterKey, `task-terms:${taskId}`),
    exploit: await sealTo(emptyExploit, arbiterKey, `exploit:${taskId}:1`),
  }),
});
const body = await response.json();
if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.error}`);
const signed = await verifyVerdict(verdictFromJson(body.verdict), body.signature, attestation.signer);
const details = JSON.parse(await openAnyText(body.details, requester, `verdict:${taskId}:1`));
const run0 = details.runs?.[0];
const ok = body.verdict.outcome === "condition-false" && signed && body.verdict.mode === attestation.mode && details.runs?.length === 2
  && run0 && BigInt(run0.before.value) === chosen.liquidity && !run0.conditionTrue;
console.log(`verdict ${body.verdict.outcome}  signature ${signed ? "valid" : "INVALID"}  ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`runs: ${details.runs?.map((r: { before: { value: string }; after: { value: string }; conditionTrue: boolean }) => `start=${r.before.value} end=${r.after.value} true=${r.conditionTrue}`).join(" | ")}`);
console.log(ok ? "PASS: the live enclave arbiter forked the chain, read the live position and judged it false (no false positive)." : "FAIL");
process.exit(ok ? 0 : 1);

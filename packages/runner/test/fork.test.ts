// Fork mode without any paid RPC: a local anvil plays "the live chain" (a v4-style pool manager and
// two hooks already deployed), and the runner forks it at a pinned block like it would Robinhood Chain.
// Also checks that core's v4PositionLiquiditySlot matches v4-core's Solidity slot math (copied below).
// Needs forge and anvil on PATH.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, type Hex, createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Condition, v4PositionLiquiditySlot } from "@enclaus/core";
import { checkTask } from "../src/index.ts";
import { compile, removeWorkdir } from "../src/compile.ts";
import { type LocalChain, startChain } from "../src/tools.ts";

const TIMEOUT = 240_000;
const POOL_ID = `0x${"ab".repeat(32)}` as Hex;
const TICK_LOWER = -32190;
const TICK_UPPER = 200;

// The "live chain" contracts. MockManager stores a position's liquidity exactly where v4's PoolManager
// does (slot math copied from v4-core StateLibrary + Position) and exposes extsload like it.
const LIVE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract MockManager {
  function positionSlot(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) public pure returns (bytes32 slot) {
    bytes32 positionKey;
    assembly ("memory-safe") {
      let fmp := mload(0x40)
      mstore(add(fmp, 0x26), salt)
      mstore(add(fmp, 0x06), tickUpper)
      mstore(add(fmp, 0x03), tickLower)
      mstore(fmp, owner)
      positionKey := keccak256(add(fmp, 0x0c), 0x3a)
      mstore(add(fmp, 0x40), 0)
      mstore(add(fmp, 0x20), 0)
      mstore(fmp, 0)
    }
    bytes32 stateSlot = keccak256(abi.encodePacked(poolId, bytes32(uint256(6))));
    bytes32 positionMapping = bytes32(uint256(stateSlot) + 6);
    slot = keccak256(abi.encodePacked(positionKey, positionMapping));
  }
  function setLiquidity(bytes32 poolId, int24 tickLower, int24 tickUpper, uint128 liquidity) external {
    bytes32 slot = positionSlot(poolId, msg.sender, tickLower, tickUpper, bytes32(0));
    assembly { sstore(slot, liquidity) }
  }
  function extsload(bytes32 slot) external view returns (bytes32 value) {
    assembly { value := sload(slot) }
  }
}

contract Hook {
  MockManager public immutable manager;
  address public immutable owner;
  bool public immutable guarded;
  constructor(MockManager m, bool guarded_) { manager = m; owner = msg.sender; guarded = guarded_; }
  function seed(bytes32 poolId, int24 lo, int24 hi, uint128 liquidity) external {
    require(msg.sender == owner, "owner");
    manager.setLiquidity(poolId, lo, hi, liquidity);
  }
  // The bug: anyone can pull the hook's liquidity (the guarded twin checks the owner).
  function withdrawLiquidity(bytes32 poolId, int24 lo, int24 hi) external {
    if (guarded) require(msg.sender == owner, "owner");
    manager.setLiquidity(poolId, lo, hi, 0);
  }
}

// Opens only at exactly 2 s after the block it was deployed in. The runner forks at that block and
// mines the exploit's deploy and run at +1 s and +2 s, so this holds in both runs only if fork block
// times are pinned (anvil's own fork clock moves with real time, so runs would drift).
contract TimedHook {
  MockManager public immutable manager;
  uint256 public immutable born;
  constructor(MockManager m) { manager = m; born = block.timestamp; }
  function seed(bytes32 poolId, int24 lo, int24 hi, uint128 liquidity) external { manager.setLiquidity(poolId, lo, hi, liquidity); }
  function withdrawLiquidity(bytes32 poolId, int24 lo, int24 hi) external {
    require(block.timestamp == born + 2, "closed");
    manager.setLiquidity(poolId, lo, hi, 0);
  }
}

contract Scenario {
  MockManager public manager = new MockManager();
  Hook public open = new Hook(manager, false);
  Hook public safe = new Hook(manager, true);
  TimedHook public timed = new TimedHook(manager);
  constructor() {
    open.seed(${POOL_ID}, ${TICK_LOWER}, ${TICK_UPPER}, 1e18);
    safe.seed(${POOL_ID}, ${TICK_LOWER}, ${TICK_UPPER}, 1e18);
    timed.seed(${POOL_ID}, ${TICK_LOWER}, ${TICK_UPPER}, 1e18);
  }
  function target() external view returns (address) { return address(open); }
}
`;

const EXPLOIT = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
interface IHook { function withdrawLiquidity(bytes32 poolId, int24 lo, int24 hi) external; }
contract Exploit {
  function run(address target) external {
    try IHook(target).withdrawLiquidity(${POOL_ID}, ${TICK_LOWER}, ${TICK_UPPER}) {} catch {}
  }
}
`;
const NO_OP = `pragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n`;

let live: LocalChain;
let manager: Address;
let openHook: Address;
let safeHook: Address;
let timedHook: Address;
let block: bigint;

const liquidityOf = (owner: Address): Condition => ({
  template: "target-loses",
  measure: { kind: "view", address: manager, signature: "extsload(bytes32)", args: [v4PositionLiquiditySlot(POOL_ID, owner, TICK_LOWER, TICK_UPPER)] },
});

beforeAll(async () => {
  live = await startChain({ chainId: 4663, timestamp: 1_790_000_000 });
  const compiled = await compile(LIVE, NO_OP);
  if (!compiled.ok) throw new Error(compiled.message);
  await removeWorkdir(compiled.workdir);
  const transport = http(live.url);
  const chain = { id: 4663, name: "live", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [live.url] } } } as const;
  const client = createPublicClient({ chain, transport, pollingInterval: 50 });
  // anvil's first public dev key: only on this throwaway local chain.
  const wallet = createWalletClient({ chain, transport, account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80") });
  const hash = await wallet.deployContract({ abi: compiled.scenario!.abi, bytecode: compiled.scenario!.bytecode });
  const scenario = (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  const abi = parseAbi(["function manager() view returns (address)", "function open() view returns (address)", "function safe() view returns (address)", "function timed() view returns (address)"]);
  [manager, openHook, safeHook, timedHook] = await Promise.all((["manager", "open", "safe", "timed"] as const).map((name) => client.readContract({ address: scenario, abi, functionName: name })));
  block = await client.getBlockNumber();
}, TIMEOUT);

afterAll(async () => {
  await live?.stop();
});

// The TypeScript slot helper must match v4-core's Solidity slot math. Pure read, runs everywhere.
it("v4PositionLiquiditySlot matches v4-core's StateLibrary + Position math", { timeout: TIMEOUT }, async () => {
  const client = createPublicClient({ chain: { id: 4663, name: "live", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [live.url] } } } as const, transport: http(live.url) });
  const solidity = await client.readContract({
    address: manager,
    abi: parseAbi(["function positionSlot(bytes32,address,int24,int24,bytes32) pure returns (bytes32)"]),
    functionName: "positionSlot",
    args: [POOL_ID, openHook, TICK_LOWER, TICK_UPPER, `0x${"00".repeat(32)}`],
  });
  expect(solidity).toBe(v4PositionLiquiditySlot(POOL_ID, openHook, TICK_LOWER, TICK_UPPER));
});

// Forking a local anvil from another local anvil is reliable in local dev but not in the CI container
// (the forked contract's storage is not served for eth_call there). The real fork path — forking
// Robinhood Chain itself — is proven by scripts/qhooks-fork-check.ts and scripts/arbiter-fork-e2e.ts.
describe.skipIf(!!process.env.CI)("fork mode (local chain as the live chain)", () => {
  it("an exploit that pulls the hook's position: condition true in both runs", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({ target: { kind: "fork", rpcUrl: live.url, blockNumber: block, address: openHook }, condition: liquidityOf(openHook), exploitSource: EXPLOIT });
    expect(verdict.outcome, verdict.message).toBe("condition-true");
    expect(verdict.runs.map((run) => run.conditionTrue)).toEqual([true, true]);
    expect(verdict.runs[0].before).toEqual({ template: "target-loses", value: 10n ** 18n });
    expect(verdict.runs[0].after).toEqual({ template: "target-loses", value: 0n });
  });

  it("the guarded twin: condition false", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({ target: { kind: "fork", rpcUrl: live.url, blockNumber: block, address: safeHook }, condition: liquidityOf(safeHook), exploitSource: EXPLOIT });
    expect(verdict.outcome, verdict.message).toBe("condition-false");
  });

  it("the fork starts from the pinned block: the live chain moving on changes nothing", { timeout: TIMEOUT }, async () => {
    // Drain the open hook on the live chain itself, after the pinned block.
    const transport = http(live.url);
    const chain = { id: 4663, name: "live", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [live.url] } } } as const;
    const wallet = createWalletClient({ chain, transport, account: privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d") });
    const client = createPublicClient({ chain, transport, pollingInterval: 50 });
    const hash = await wallet.writeContract({ address: openHook, abi: parseAbi(["function withdrawLiquidity(bytes32,int24,int24)"]), functionName: "withdrawLiquidity", args: [POOL_ID, TICK_LOWER, TICK_UPPER] });
    await client.waitForTransactionReceipt({ hash });
    // Still true at the pinned block (liquidity there is 1e18); a fork of the newer block has nothing to lose.
    const pinned = await checkTask({ target: { kind: "fork", rpcUrl: live.url, blockNumber: block, address: openHook }, condition: liquidityOf(openHook), exploitSource: EXPLOIT });
    expect(pinned.outcome, pinned.message).toBe("condition-true");
    const latest = await checkTask({ target: { kind: "fork", rpcUrl: live.url, blockNumber: await client.getBlockNumber(), address: openHook }, condition: liquidityOf(openHook), exploitSource: EXPLOIT });
    expect(latest.outcome).toBe("invalid-task");
  });

  it("block times on the fork are pinned to the forked block (+1 s per block), the same in both runs", { timeout: TIMEOUT }, async () => {
    const verdict = await checkTask({ target: { kind: "fork", rpcUrl: live.url, blockNumber: block, address: timedHook }, condition: liquidityOf(timedHook), exploitSource: EXPLOIT });
    expect(verdict.outcome, verdict.message).toBe("condition-true");
  });
});

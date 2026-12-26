// One run: fresh local chain, deploy the scenario (or fork a real chain), deploy the worker's
// Exploit, read the condition, call run(target), read it again.
// Contracts on anvil have no cheat codes, so the exploit can only do what a real contract could.

import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  parseAbiItem,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Condition, type ConditionReading, isConditionTrue, isValidStartingState, measureCalldata } from "@enclaus/core";
import type { Artifact } from "./compile.ts";
import { startChain } from "./tools.ts";

// anvil's well-known development keys (accounts 0 and 1 of its default mnemonic). Local only.
const DEPLOYER_KEY: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ATTACKER_KEY: Hex = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

/** ETH the Exploit contract holds before it runs, so it can deposit or pay gas-like costs. */
export const EXPLOIT_FLOAT = parseEther("10");
const RUN_GAS = 25_000_000n;
const ROBINHOOD_CHAIN_ID = 4663;
const FIXED_TIMESTAMP = 1_790_000_000;

export type TargetSpec =
  | { kind: "source"; scenario: Artifact; scenarioEth: string; noCodeSizeLimit?: boolean }
  | { kind: "fork"; rpcUrl: string; blockNumber: bigint; address: Address };

export interface RunResult {
  /** false when the task's own starting state already satisfies the condition. */
  validStart: boolean;
  exploitStatus: "success" | "reverted";
  conditionTrue: boolean;
  target: Address;
  exploit: Address;
  before: ConditionReading;
  after: ConditionReading;
  gasUsed: bigint;
}

export async function executeRun(target: TargetSpec, exploit: Artifact, condition: Condition): Promise<RunResult> {
  const [result] = await executeRunMulti(target, exploit, [condition], true);
  return result!;
}

/**
 * One run that reads several conditions before and after the same exploit transaction. With
 * `strict`, a condition that cannot be read (e.g. its view does not exist) fails the run, as a
 * single check always has; otherwise that condition's result is null and the others still count.
 * The exploit runs once either way, so trying more conditions costs no extra run.
 */
export async function executeRunMulti(target: TargetSpec, exploit: Artifact, conditions: Condition[], strict = false): Promise<(RunResult | null)[]> {
  const chain = await startChain({
    chainId: ROBINHOOD_CHAIN_ID,
    timestamp: FIXED_TIMESTAMP,
    fork: target.kind === "fork" ? { rpcUrl: target.rpcUrl, blockNumber: target.blockNumber } : undefined,
    noCodeSizeLimit: target.kind === "source" && target.noCodeSizeLimit === true,
  });
  try {
    const viemChain = defineChain({
      id: ROBINHOOD_CHAIN_ID,
      name: "enclaus-check",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.url] } },
    });
    const transport = http(chain.url);
    // viem polls for receipts every 4 s by default; anvil mines instantly, so poll fast.
    // (Without this, each check spent ~24 s just waiting: 3 receipts x 2 runs x 4 s.)
    const publicClient = createPublicClient({ chain: viemChain, transport, pollingInterval: 50 });
    const testClient = createTestClient({ chain: viemChain, transport, mode: "anvil" });
    const deployer = createWalletClient({ chain: viemChain, transport, account: privateKeyToAccount(DEPLOYER_KEY) });
    const attacker = createWalletClient({ chain: viemChain, transport, account: privateKeyToAccount(ATTACKER_KEY) });
    if (target.kind === "fork") {
      // A fork mines on wall-clock time by default, so two runs would see different block times.
      // Pin them: the first new block is the forked block's time + 1 s, then 1 s per block.
      const forked = await publicClient.getBlock({ blockNumber: target.blockNumber });
      await testClient.setNextBlockTimestamp({ timestamp: forked.timestamp + 1n });
      await testClient.setBlockTimestampInterval({ interval: 1 });
    }

    // 1. The target: deploy the requester's scenario, or use the forked contract.
    let targetAddress: Address;
    if (target.kind === "source") {
      const scenario = await deploy(publicClient, deployer, target.scenario, parseEther(target.scenarioEth));
      targetAddress = (await publicClient.readContract({ address: scenario, abi: parseAbi(["function target() view returns (address)"]), functionName: "target" })) as Address;
    } else {
      targetAddress = target.address;
    }

    // 2. The worker's Exploit, deployed by the attacker account, with a fixed ETH float.
    const exploitAddress = await deploy(publicClient, attacker, exploit, 0n);
    await testClient.setBalance({ address: exploitAddress, value: EXPLOIT_FLOAT });

    // 3. Conditions before, run, conditions after.
    const read = async (condition: Condition): Promise<ConditionReading | null> => {
      try {
        return await readCondition(publicClient, condition, targetAddress, exploitAddress);
      } catch (error) {
        if (strict) throw error;
        return null;
      }
    };
    const before = await Promise.all(conditions.map(read));
    const hash = await attacker.writeContract({
      address: exploitAddress,
      abi: parseAbi(["function run(address target)"]),
      functionName: "run",
      args: [targetAddress],
      gas: RUN_GAS,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const after = await Promise.all(conditions.map(read));
    const exploitStatus = receipt.status === "success" ? "success" : "reverted";

    return conditions.map((condition, i) => {
      const start = before[i];
      const end = after[i];
      if (!start || !end) return null;
      const validStart = isValidStartingState(condition, start, exploitAddress);
      return {
        validStart,
        exploitStatus,
        // A reverted exploit changed nothing on chain, so it cannot make the condition true.
        conditionTrue: validStart && exploitStatus === "success" && isConditionTrue(condition, start, end, exploitAddress),
        target: targetAddress,
        exploit: exploitAddress,
        before: start,
        after: end,
        gasUsed: receipt.gasUsed,
      };
    });
  } finally {
    await chain.stop();
  }
}

/**
 * Deploys the scenario on a fresh chain (same fixed time and keys as a run) and reads the first
 * `count` storage slots of its target. Kestrel uses it to try values a contract keeps "private":
 * storage is public on any chain, so a secret kept there is readable by anyone. Source targets only.
 */
export async function readTargetStorage(scenario: Artifact, scenarioEth: string, count: number, noCodeSizeLimit = false): Promise<{ target: Address; words: Hex[] }> {
  const chain = await startChain({ chainId: ROBINHOOD_CHAIN_ID, timestamp: FIXED_TIMESTAMP, noCodeSizeLimit });
  try {
    const viemChain = defineChain({
      id: ROBINHOOD_CHAIN_ID,
      name: "enclaus-check",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.url] } },
    });
    const transport = http(chain.url);
    const publicClient = createPublicClient({ chain: viemChain, transport, pollingInterval: 50 });
    const deployer = createWalletClient({ chain: viemChain, transport, account: privateKeyToAccount(DEPLOYER_KEY) });
    const scenarioAddress = await deploy(publicClient, deployer, scenario, parseEther(scenarioEth));
    const target = (await publicClient.readContract({ address: scenarioAddress, abi: parseAbi(["function target() view returns (address)"]), functionName: "target" })) as Address;
    const words: Hex[] = [];
    for (let slot = 0; slot < count; slot++) {
      words.push(((await publicClient.getStorageAt({ address: target, slot: `0x${slot.toString(16)}` })) ?? "0x0") as Hex);
    }
    return { target, words };
  } finally {
    await chain.stop();
  }
}

async function deploy(
  publicClient: PublicClient,
  wallet: ReturnType<typeof createWalletClient>,
  artifact: Artifact,
  value: bigint,
): Promise<Address> {
  const hash = await wallet.deployContract({
    abi: artifact.abi as Abi,
    bytecode: artifact.bytecode,
    value,
    account: wallet.account!,
    chain: wallet.chain,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("deployment reverted");
  return receipt.contractAddress;
}

async function readCondition(client: PublicClient, condition: Condition, target: Address, attacker: Address): Promise<ConditionReading> {
  const view = (signature: string, returns: "address" | "uint256" | "bool") =>
    client.readContract({ address: target, abi: [parseAbiItem(`function ${signature} view returns (${returns})`)], functionName: signature.slice(0, -2) });

  switch (condition.template) {
    case "funds-leave": {
      if (condition.asset.kind === "eth") return { template: "funds-leave", attackerBalance: await client.getBalance({ address: attacker }) };
      const token = condition.asset.address ?? (condition.asset.getter ? ((await view(condition.asset.getter, "address")) as Address) : target);
      const balance = await client.readContract({
        address: token,
        abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
        functionName: "balanceOf",
        args: [attacker],
      });
      return { template: "funds-leave", attackerBalance: balance, attackerEth: await client.getBalance({ address: attacker }) };
    }
    case "role-taken":
      return { template: "role-taken", holder: (await view(condition.getter, "address")) as Address };
    case "flag-flips":
      return { template: "flag-flips", value: (await view(condition.getter, "bool")) as boolean };
    case "invariant":
      return {
        template: "invariant",
        lhs: (await view(condition.lhs, "uint256")) as bigint,
        rhs: (await view(condition.rhs, "uint256")) as bigint,
      };
    case "target-loses": {
      const measure = condition.measure;
      if (measure.kind === "eth") return { template: "target-loses", value: await client.getBalance({ address: measure.holder ?? target }) };
      if (measure.kind === "erc20") {
        const balance = await client.readContract({
          address: measure.token,
          abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
          functionName: "balanceOf",
          args: [measure.holder ?? target],
        });
        return { template: "target-loses", value: balance };
      }
      const { data } = await client.call({ to: measure.address, data: measureCalldata(measure) });
      if (!data || data.length < 66) throw new Error(`measure ${measure.signature} returned no uint256`);
      return { template: "target-loses", value: BigInt(data.slice(0, 66)) };
    }
  }
}

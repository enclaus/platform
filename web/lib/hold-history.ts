// How long a wallet has held a token: its balance at the start of a window (for holder contests, the last two hours),
// at evenly spaced points inside it, and now. The lowest of those is what the rule checks (docs/token-utility.md
// section 4): a balance bought minutes before submitting and sold minutes after does not count as holding.
//
// Why samples and not the token's Transfer events: the production RPC is on a plan that limits eth_getLogs to a
// 10 block range, far too small for a two hour window (about 70,000 blocks). Reading balanceOf at an old block works
// there, so the history is sampled. Said plainly, this is not continuous proof: tokens moved away and back between
// two samples would not be seen, and one stack of tokens passed between wallets timed around the samples would
// not be seen either. That is accepted for small bounties; exact checking needs a plan with wide getLogs ranges.
//
// This file imports nothing from the server environment, so it also runs in plain Node for checks against the real
// chain. The chain is passed in (HoldChain), which is how the tests replay a wallet's history.
import type { Address, PublicClient } from "viem";
import { type BlockReader, recentBlockBefore } from "./chain-block.ts";

const BALANCE_OF = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] }] as const;

/** Samples inside the window, besides its start: every 15 minutes for a two hour window, the last one at the end. */
export const HOLD_SAMPLES = 8;

/** A start block up to this many seconds before the window start is accepted (the window is then a little longer, never shorter). */
const START_TOLERANCE_SECONDS = 600;
/** The estimate aims this far before the window start, so it usually lands on the right side of it. */
const START_BIAS_SECONDS = 120;
/** How far back to look to measure the recent block rate. */
const RATE_PROBE_BLOCKS = 50_000n;

/** The two chain reads the check needs. */
export interface HoldChain extends BlockReader {
  balanceOf(token: Address, holder: Address, blockNumber: bigint): Promise<bigint>;
}

export interface Holding {
  /** The lowest balance among the samples, the window start and the end included. */
  lowest: bigint;
  /** The balance at each sampled block, oldest first. */
  balances: bigint[];
  startBlock: bigint;
  endBlock: bigint;
}

/**
 * The block to start the window from: its timestamp is at or before `target` and at most START_TOLERANCE_SECONDS
 * before it. Estimated from the recent block rate and checked against the block's own timestamp (two reads in the
 * usual case); if the rate was uneven and two estimates miss, falls back to an exact search.
 */
export async function windowStartBlock(chain: BlockReader, end: { number: bigint; timestamp: bigint }, windowSeconds: number): Promise<bigint> {
  const target = end.timestamp - BigInt(windowSeconds);
  const inRange = (timestamp: bigint) => timestamp <= target && timestamp >= target - BigInt(START_TOLERANCE_SECONDS);
  const exact = () => recentBlockBefore(chain, Number(target), end.number);
  if (end.number <= RATE_PROBE_BLOCKS) return exact();

  const probe = await chain.getBlock({ blockNumber: end.number - RATE_PROBE_BLOCKS });
  const probeSeconds = end.timestamp - probe.timestamp;
  if (probeSeconds <= 0n) return exact();
  let blocksPerSecond = Number(RATE_PROBE_BLOCKS) / Number(probeSeconds);
  for (let attempt = 0; attempt < 2; attempt++) {
    const back = BigInt(Math.round((windowSeconds + START_BIAS_SECONDS) * blocksPerSecond));
    if (back >= end.number) return exact();
    const guess = end.number - back;
    const block = await chain.getBlock({ blockNumber: guess });
    if (inRange(block.timestamp)) return guess;
    // Measure the rate again over the stretch just tried, then try once more.
    const seconds = end.timestamp - block.timestamp;
    if (seconds <= 0n) break;
    blocksPerSecond = Number(end.number - guess) / Number(seconds);
  }
  return exact();
}

/**
 * Reads the balance of `wallet` at the start of the `windowSeconds` that end at `endBlock` (default: the latest
 * block), at HOLD_SAMPLES evenly spaced blocks after it, and at the end. The window is measured on the chain's own
 * clock, not the caller's. Throws when the chain cannot be read; the caller decides what that means.
 */
export async function readHoldingProfile(chain: HoldChain, token: Address, wallet: Address, windowSeconds: number, endBlock?: bigint): Promise<Holding> {
  const end = await chain.getBlock(endBlock === undefined ? undefined : { blockNumber: endBlock });
  if (end.number === null) throw new Error("the chain returned a pending block");
  const startBlock = await windowStartBlock(chain, { number: end.number, timestamp: end.timestamp }, windowSeconds);
  const span = end.number - startBlock;
  const blocks = Array.from({ length: HOLD_SAMPLES + 1 }, (_, i) => startBlock + (span * BigInt(i)) / BigInt(HOLD_SAMPLES));
  const balances = await Promise.all(blocks.map((block) => chain.balanceOf(token, wallet, block)));
  return { lowest: balances.reduce((lowest, balance) => (balance < lowest ? balance : lowest)), balances, startBlock, endBlock: end.number };
}

/** Adapts a viem public client to the reads above. */
export function holdChainFrom(client: PublicClient): HoldChain {
  return {
    getBlock: (args) => client.getBlock(args),
    balanceOf: (token, holder, blockNumber) => client.readContract({ address: token, abi: BALANCE_OF, functionName: "balanceOf", args: [holder], blockNumber }),
  };
}

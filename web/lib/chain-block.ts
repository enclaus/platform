// Finds the last block mined strictly before a unix time, by binary search on block timestamps (~30 reads on a
// chain with hundreds of millions of blocks). Used to weigh votes at the moment a vote closes.

export interface BlockReader {
  getBlock(args?: { blockNumber?: bigint }): Promise<{ number: bigint | null; timestamp: bigint }>;
}

export async function lastBlockBefore(client: BlockReader, unixSeconds: number): Promise<bigint> {
  const target = BigInt(unixSeconds);
  const latest = await client.getBlock();
  if (latest.number === null) throw new Error("the chain returned a pending block");
  if (latest.timestamp < target) throw new Error("the chain has not reached that time yet");
  // Invariant: block `low` is before the time (or is block 0), block `high` is at or after it.
  let low = 0n;
  let high = latest.number;
  const genesis = await client.getBlock({ blockNumber: 0n });
  if (genesis.timestamp >= target) throw new Error("that time is before the chain started");
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    const block = await client.getBlock({ blockNumber: middle });
    if (block.timestamp < target) low = middle;
    else high = middle;
  }
  return low;
}

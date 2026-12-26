// Reads ERC-20 transfers out of a transaction receipt: for the origin leg of a cross-chain payment
// (Base, Arbitrum) and for the delivery leg on Robinhood Chain (near-intents.ts).
import { type Address, type Hex, type PublicClient, decodeEventLog, getAddress, parseAbi } from "viem";
import type { DeliveryReader, OriginReader, OriginTransfer } from "./near-intents.ts";

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

/** Sums Transfer events of `asset` to `to` in a receipt; `from` is the sender of the largest one. */
export function transfersTo(logs: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }>, asset: Address, to: Address): { amount: bigint; from: Address | null } {
  let amount = 0n;
  let from: Address | null = null;
  let largest = -1n;
  for (const log of logs) {
    if (log.address.toLowerCase() !== asset.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: TRANSFER, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (event.eventName !== "Transfer" || event.args.to.toLowerCase() !== to.toLowerCase()) continue;
      amount += event.args.value;
      if (event.args.value > largest) {
        largest = event.args.value;
        from = getAddress(event.args.from);
      }
    } catch {
      // not a Transfer event
    }
  }
  return { amount, from };
}

/** Origin chains by CAIP-2, each with how many blocks on top make a transfer count as final. */
export function originReader(clients: Map<string, { client: PublicClient; confirmations: number }>): OriginReader {
  return async (network, txHash, asset, to): Promise<OriginTransfer> => {
    const chain = clients.get(network);
    if (!chain) return { state: "missing" };
    let receipt;
    try {
      receipt = await chain.client.getTransactionReceipt({ hash: txHash });
    } catch {
      // Not mined yet, or the RPC does not know it yet.
      return { state: "pending" };
    }
    if (receipt.status !== "success") return { state: "failed" };
    const { amount, from } = transfersTo(receipt.logs, asset, to);
    if (amount === 0n || !from) return { state: "missing" };
    // An RPC that is down or rate limited only delays the payment: the client retries.
    const head = await chain.client.getBlockNumber().catch(() => null);
    if (head === null || head - receipt.blockNumber + 1n < BigInt(chain.confirmations)) return { state: "pending" };
    return { state: "final", from, amount };
  };
}

/** Robinhood Chain: what the recipient received in one delivery transaction. */
export function deliveryReader(client: PublicClient): DeliveryReader {
  return async (txHash, asset, recipient) => {
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") return 0n;
    return transfersTo(receipt.logs, asset, recipient).amount;
  };
}

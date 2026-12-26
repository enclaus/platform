"use client";
// The browser wallet (any EIP-1193 wallet), without a wallet library. Every transaction goes to
// Robinhood Chain (4663): the wallet is asked to switch first, and refused if it cannot.
import { type Address, type EIP1193Provider, type Hex, createPublicClient, createWalletClient, custom, defineChain, erc20Abi } from "viem";
import { arbitrum, base } from "viem/chains";

export const ROBINHOOD_CHAIN = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  // The wallet's own RPC is used; this entry only satisfies the type.
  rpcUrls: { default: { http: [] } },
});

export class WalletError extends Error {}

function provider(): EIP1193Provider {
  const ethereum = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
  if (!ethereum) throw new WalletError("No browser wallet found. Install one (for example Rabby or MetaMask) and reload.");
  return ethereum;
}

/** The wallet client for the signed-in address. Throws if the wallet shows another account. */
export async function walletFor(expected: Address) {
  const client = createWalletClient({ chain: ROBINHOOD_CHAIN, transport: custom(provider()) });
  const [account] = await client.requestAddresses();
  if (!account || account.toLowerCase() !== expected.toLowerCase()) {
    throw new WalletError(`Your wallet is on ${account ?? "no account"}; switch it to the signed-in wallet ${expected}.`);
  }
  return { client, account };
}

/** Sends one transaction on Robinhood Chain and returns its hash (the caller waits for it on the server). */
export async function sendOnRobinhood(expected: Address, tx: { to: Address; data: Hex; value: bigint }): Promise<Hex> {
  const { client, account } = await walletFor(expected);
  if ((await client.getChainId()) !== ROBINHOOD_CHAIN.id) {
    try {
      await client.switchChain({ id: ROBINHOOD_CHAIN.id });
    } catch {
      throw new WalletError("Switch your wallet to Robinhood Chain (chain id 4663). If it is not listed, add it in the wallet first.");
    }
  }
  return client.sendTransaction({ account, to: tx.to, data: tx.data, value: tx.value });
}

/**
 * Reads Robinhood Chain through the wallet's own RPC (asks the wallet to switch first). Used where the
 * question itself is sealed (which contract a task targets): it never goes to our server.
 */
export async function readOnRobinhood() {
  const ethereum = provider();
  const wallet = createWalletClient({ chain: ROBINHOOD_CHAIN, transport: custom(ethereum) });
  if ((await wallet.getChainId()) !== ROBINHOOD_CHAIN.id) {
    try {
      await wallet.switchChain({ id: ROBINHOOD_CHAIN.id });
    } catch {
      throw new WalletError("Switch your wallet to Robinhood Chain (chain id 4663). If it is not listed, add it in the wallet first.");
    }
  }
  return createPublicClient({ chain: ROBINHOOD_CHAIN, transport: custom(ethereum) });
}

/**
 * A top-up (lib/topup.ts): one USDC transfer on Base or Arbitrum to the NEAR Intents deposit address, from
 * the signed-in wallet. Switches the wallet to that chain (adding it if needed) and waits for the receipt.
 */
export async function sendUsdcOn(expected: Address, chainId: 8453 | 42161, usdc: Address, to: Address, amount: bigint): Promise<Hex> {
  const chain = chainId === base.id ? base : arbitrum;
  const ethereum = provider();
  const wallet = createWalletClient({ chain, transport: custom(ethereum) });
  const [account] = await wallet.requestAddresses();
  if (!account || account.toLowerCase() !== expected.toLowerCase()) throw new WalletError(`Your wallet is on ${account ?? "no account"}; switch it to the signed-in wallet ${expected}.`);
  if ((await wallet.getChainId()) !== chain.id) {
    try {
      await wallet.switchChain({ id: chain.id });
    } catch {
      try {
        await wallet.addChain({ chain });
      } catch {
        throw new WalletError(`Switch your wallet to ${chain.name} (chain id ${chain.id}).`);
      }
    }
  }
  const reader = createPublicClient({ chain, transport: custom(ethereum) });
  const balance = await reader.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (balance < amount) throw new WalletError(`This wallet holds ${Number(balance) / 1e6} USDC on ${chain.name}; the top-up needs ${Number(amount) / 1e6}.`);
  const hash = await wallet.writeContract({ account, address: usdc, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new WalletError(`The USDC transfer failed on ${chain.name} (${hash}).`);
  return hash;
}

/** A readable message for wallet and network errors. */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
  return /reject|denied|cancel/i.test(text) ? "Cancelled in the wallet." : text;
}

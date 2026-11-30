// Read-only access to Robinhood Chain for the API (receipts of lock transactions).
// CHAIN_RPC_URL: the local fork (http://127.0.0.1:18545) in development; a real RPC in production.
import { createPublicClient, defineChain, http } from "viem";
import { serverEnv } from "./env";

export function chainClient() {
  const url = serverEnv("CHAIN_RPC_URL");
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  return createPublicClient({ chain, transport: http(url) });
}

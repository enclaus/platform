// Starts Kestrel's paid scan API.
//   SCAN_PORT            default 8090
//   SCAN_PUBLIC_URL      e.g. https://kestrel.enclaus.dev (used in the payment requirements)
//   SCAN_PAY_TO          address that receives the payments (required)
//   SCAN_PRICE           atomic USDG units per scan, default 100000 (0.10 USDG)
//   SCAN_CHAIN_RPC_URL   Robinhood Chain RPC (required; never logged)
//   SCAN_ASSET           token contract, default USDG (tests point it at a mock with the same interface)
//   SCAN_TOKEN_ADDRESS   Enclaus token (optional; the holder discount is off without it)
//   SCAN_TOKEN_DISCOUNT_MIN  whole tokens a payer must hold for the holder price (with SCAN_TOKEN_ADDRESS)
//   SCAN_DISCOUNT_PRICE  holder price in atomic USDG units, default 80000 (0.08 USDG)
//   SCAN_KEY_FILE        relayer key file, created on first start (default ./.data/relayer-key.txt;
//                        in Docker /data/relayer-key.txt). The relayer pays the gas for settling.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, parseAbi, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { searchExploit } from "@enclaus/kestrel";
import { VERSION, createScanService } from "./service.ts";
import { CHAIN_ID, type PriceConfig, USDG, USDG_DOMAIN, settle } from "./x402.ts";

const env = (name: string, fallback?: string) => {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const rpcUrl = env("SCAN_CHAIN_RPC_URL");
const payTo = env("SCAN_PAY_TO");
if (!isAddress(payTo)) throw new Error("SCAN_PAY_TO must be an address");
const keyFile = process.env.SCAN_KEY_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.data/relayer-key.txt");
if (!existsSync(keyFile)) {
  mkdirSync(path.dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, `${generatePrivateKey()}\n`, { mode: 0o600 });
}
const relayer = privateKeyToAccount(readFileSync(keyFile, "utf8").trim() as Hex);

const chain = defineChain({ id: CHAIN_ID, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 500 });
const wallet = createWalletClient({ chain, transport: http(rpcUrl), account: relayer });

const price: PriceConfig = {
  amount: BigInt(env("SCAN_PRICE", "100000")),
  payTo: getAddress(payTo),
  asset: getAddress(env("SCAN_ASSET", USDG)) as Address,
  domain: USDG_DOMAIN,
  maxTimeoutSeconds: 120,
};

// Holder discount: on only when a token address and a minimum are set.
const tokenAddress = process.env.SCAN_TOKEN_ADDRESS;
const tokenMin = process.env.SCAN_TOKEN_DISCOUNT_MIN;
let discount: Parameters<typeof createScanService>[0]["discount"];
if (tokenAddress && tokenMin && isAddress(tokenAddress)) {
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
  const token = getAddress(tokenAddress);
  const [decimals, symbol] = await Promise.all([
    publicClient.readContract({ address: token, abi: erc20, functionName: "decimals" }),
    publicClient.readContract({ address: token, abi: erc20, functionName: "symbol" }),
  ]);
  const minUnits = parseUnits(tokenMin, decimals);
  discount = {
    price: BigInt(env("SCAN_DISCOUNT_PRICE", "80000")),
    minTokens: tokenMin,
    tokenSymbol: symbol,
    isHolder: async (holder) => (await publicClient.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [holder] })) >= minUnits,
  };
}

const server = createScanService({
  price,
  publicUrl: env("SCAN_PUBLIC_URL", "http://127.0.0.1:8090"),
  search: searchExploit,
  settle: (payment) => settle(payment, price, publicClient, wallet),
  relayer: relayer.address,
  discount,
  concurrent: Number(process.env.SCAN_CONCURRENT ?? 2),
  maxWaiting: Number(process.env.SCAN_MAX_WAITING ?? 10),
});
const port = Number(process.env.SCAN_PORT ?? 8090);
server.listen(port, () => console.log(`kestrel scan api ${VERSION} on :${port}; relayer ${relayer.address}; pay to ${price.payTo}; price ${price.amount} units; holder discount ${discount ? `${discount.price} units for ${discount.minTokens} ${discount.tokenSymbol}` : "off"}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));

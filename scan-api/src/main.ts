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
//   SCAN_HOLDER_MIN      whole tokens a wallet must hold for free scans (with SCAN_TOKEN_ADDRESS; free scans
//                        are off without it)
//   SCAN_FREE_PER_DAY    free scans per holder wallet per UTC day, default 5
//   SCAN_FREE_DB         free-scan counter (SQLite), default next to the relayer key (Docker: /data/free-scans.sqlite)
//   SCAN_KEY_FILE        relayer key file, created on first start (default ./.data/relayer-key.txt;
//                        in Docker /data/relayer-key.txt). The relayer pays the gas for settling.
//   SCAN_ADDRESS_PER_IP_PER_DAY    free scans by contract address, per caller IP per UTC day, default 3 (0 turns it off)
//   SCAN_ADDRESS_TOTAL_PER_DAY     ceiling across every caller, default 30
//   SCAN_ADDRESS_FREE_DB           counters (SQLite), default next to the relayer key
//   SCAN_PARTNER_KEYS              partners with their own quota for scans by address: comma-separated
//                                  name:sha256hex (SHA-256 of the key they send as X-Partner-Key; the key
//                                  itself is never stored here), e.g. kept:9f86d0...
//   SCAN_PARTNER_PER_DAY           scans by address per partner per UTC day, default 200
//   SCAN_ADDRESS_DEADLINE_MS       one deadline for a whole scan by address (lookup, queue, flatten, compile, search),
//                                  default 45000; past it a 504 and the quota back
//   SCAN_PARTNER_DEADLINE_MS       per-partner override, comma-separated name:ms, e.g. autonomo:40000
//   SCAN_NEAR                      1 turns on cross-chain payment (USDC on Base or Arbitrum, delivered as USDG by
//                                  NEAR Intents 1Click; near-intents.ts). Token key file created next to the relayer key
//   SCAN_NEAR_ORIGINS              comma-separated, default base,arbitrum
//   SCAN_BASE_RPC_URL              default https://base-rpc.publicnode.com; SCAN_ARBITRUM_RPC_URL default https://arbitrum-one-rpc.publicnode.com
//   SCAN_ONECLICK_JWT              1Click API key (optional; without it 1Click charges its unauthenticated fee). Never logged
//   SCAN_BLOCKSCOUT_API_KEY        Blockscout PRO API key (optional): scans by address also read contracts verified only on Blockscout. Never logged
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, parseAbi, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { arbitrum, base } from "viem/chains";
import { searchExploit } from "@enclaus/kestrel";
import { deliveryReader, originReader } from "./chain-readers.ts";
import { DEFAULT_ORIGINS, USDG_ONECLICK, createNearIntents, oneClickHttp, openClaimStore } from "./near-intents.ts";
import { openFreeQuota } from "./free-quota.ts";
import { openUsageStats } from "./usage-stats.ts";
import { openScanResults } from "./scan-results.ts";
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

// Holder benefits: each on only when the token address and its own minimum are set.
const tokenAddress = process.env.SCAN_TOKEN_ADDRESS;
const tokenMin = process.env.SCAN_TOKEN_DISCOUNT_MIN;
const holderMin = process.env.SCAN_HOLDER_MIN;
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const tokenFacts = tokenAddress && isAddress(tokenAddress)
  ? await Promise.all([
      publicClient.readContract({ address: getAddress(tokenAddress), abi: erc20, functionName: "decimals" }),
      publicClient.readContract({ address: getAddress(tokenAddress), abi: erc20, functionName: "symbol" }),
    ])
  : null;
const holdsAtLeast = (min: string) => {
  const minUnits = parseUnits(min, tokenFacts![0]);
  return async (holder: Address) => (await publicClient.readContract({ address: getAddress(tokenAddress!), abi: erc20, functionName: "balanceOf", args: [holder] })) >= minUnits;
};

let discount: Parameters<typeof createScanService>[0]["discount"];
if (tokenFacts && tokenMin) {
  const [, symbol] = tokenFacts;
  discount = {
    price: BigInt(env("SCAN_DISCOUNT_PRICE", "80000")),
    minTokens: tokenMin,
    tokenSymbol: symbol,
    isHolder: holdsAtLeast(tokenMin),
  };
}

// Free scans for holders (docs/plan-free-scans.md): a holder pass, a minimum, a daily count per wallet.
let freeScans: Parameters<typeof createScanService>[0]["freeScans"];
if (tokenFacts && holderMin) {
  freeScans = {
    quota: openFreeQuota(process.env.SCAN_FREE_DB ?? path.join(path.dirname(keyFile), "free-scans.sqlite"), Number(process.env.SCAN_FREE_PER_DAY ?? 5)),
    minTokens: holderMin,
    tokenSymbol: tokenFacts[1],
    isHolder: holdsAtLeast(holderMin),
    // viem's verifyMessage on the chain client: also accepts smart-contract wallets (ERC-1271)
    verify: (args) => publicClient.verifyMessage(args),
  };
}

// Free scans of a deployed, verified contract by address (docs/private-scan-enclave-design.md): no
// wallet, no payment. Off with SCAN_ADDRESS_PER_IP_PER_DAY=0.
const addressPerIp = Number(process.env.SCAN_ADDRESS_PER_IP_PER_DAY ?? 3);
const addressScansDb = process.env.SCAN_ADDRESS_FREE_DB ?? path.join(path.dirname(keyFile), "address-scans.sqlite");
/** SCAN_PARTNER_KEYS ("name:sha256hex,...") into a lookup by key hash; undefined when none are set. */
function parsePartnerKeys(raw: string) {
  const byKeyHash = new Map<string, string>();
  for (const entry of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [name, hash] = entry.split(":");
    if (!name || !/^[0-9a-f]{64}$/.test(hash ?? "")) throw new Error("SCAN_PARTNER_KEYS entries must be name:sha256hex");
    byKeyHash.set(hash, name);
  }
  if (byKeyHash.size === 0) return undefined;
  const quota = openFreeQuota(addressScansDb.replace(/\.sqlite$/, "-partners.sqlite"), Number(process.env.SCAN_PARTNER_PER_DAY ?? 200));
  return { quota, byKeyHash };
}

/** A whole number of milliseconds from 1 s to 10 min, or undefined when unset. */
function positiveMs(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 1_000 || ms > 600_000) throw new Error(`${name} must be milliseconds between 1000 and 600000`);
  return ms;
}
/** SCAN_PARTNER_DEADLINE_MS ("name:ms,...") into a map by partner name. */
function parsePartnerDeadlines(raw: string): Map<string, number> {
  const byName = new Map<string, number>();
  for (const entry of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [name, ms] = entry.split(":");
    const value = positiveMs(ms, "SCAN_PARTNER_DEADLINE_MS");
    if (!name || value === undefined) throw new Error("SCAN_PARTNER_DEADLINE_MS entries must be name:ms");
    byName.set(name, value);
  }
  return byName;
}

const addressScans = addressPerIp > 0
  ? {
      perIp: openFreeQuota(addressScansDb, addressPerIp),
      total: openFreeQuota(addressScansDb.replace(/\.sqlite$/, "-total.sqlite"), Number(process.env.SCAN_ADDRESS_TOTAL_PER_DAY ?? 30)),
      partners: parsePartnerKeys(process.env.SCAN_PARTNER_KEYS ?? ""),
      deadlineMs: positiveMs(process.env.SCAN_ADDRESS_DEADLINE_MS, "SCAN_ADDRESS_DEADLINE_MS"),
      partnerDeadlineMs: parsePartnerDeadlines(process.env.SCAN_PARTNER_DEADLINE_MS ?? ""),
    }
  : undefined;

// Cross-chain payment by NEAR Intents (off unless SCAN_NEAR=1). The treasury receives exactly the price in
// USDG on Robinhood Chain; the payer covers the swap and delivery fee in what they deposit.
let near: ReturnType<typeof createNearIntents> | undefined;
if (process.env.SCAN_NEAR === "1") {
  const nearKeyFile = path.join(path.dirname(keyFile), "near-token-key.txt");
  if (!existsSync(nearKeyFile)) writeFileSync(nearKeyFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  const wanted = (process.env.SCAN_NEAR_ORIGINS ?? "base,arbitrum").split(",").map((x) => x.trim());
  const chains = {
    base: { chain: base, origin: DEFAULT_ORIGINS[0]!, rpc: process.env.SCAN_BASE_RPC_URL ?? "https://base-rpc.publicnode.com" },
    arbitrum: { chain: arbitrum, origin: DEFAULT_ORIGINS[1]!, rpc: process.env.SCAN_ARBITRUM_RPC_URL ?? "https://arbitrum-one-rpc.publicnode.com" },
  } as const;
  const picked = wanted.map((name) => {
    const entry = chains[name as keyof typeof chains];
    if (!entry) throw new Error(`SCAN_NEAR_ORIGINS: unknown origin ${name}`);
    return entry;
  });
  const clients = new Map(picked.map((p) => [p.origin.network, { client: createPublicClient({ chain: p.chain, transport: http(p.rpc) }) as never, confirmations: 3 }]));
  near = createNearIntents({
    origins: picked.map((p) => p.origin),
    destination: { network: "eip155:4663", asset: price.asset, amount: price.amount.toString(), recipient: price.payTo },
    destinationOneClickAsset: USDG_ONECLICK,
    tokenKey: Buffer.from(readFileSync(nearKeyFile, "utf8").trim(), "hex"),
    tokenKeyId: "k1",
    oneClick: oneClickHttp(undefined, process.env.SCAN_ONECLICK_JWT || undefined),
    readOrigin: originReader(clients),
    readDelivery: deliveryReader(publicClient as never),
    claims: openClaimStore(process.env.SCAN_NEAR_DB ?? path.join(path.dirname(keyFile), "near-claims.sqlite")),
  });
}

const server = createScanService({
  near,
  price,
  publicUrl: env("SCAN_PUBLIC_URL", "http://127.0.0.1:8090"),
  search: searchExploit,
  settle: (payment) => settle(payment, price, publicClient, wallet),
  relayer: relayer.address,
  discount,
  freeScans,
  addressScans,
  // Daily counts only (no addresses, IPs or code), next to the other counters on the data volume.
  usage: openUsageStats(process.env.SCAN_USAGE_DB ?? path.join(path.dirname(keyFile), "usage.sqlite")),
  // Shareable none-found / could-not-check results of scans by address, 90 days (never a hit).
  results: addressScans
    ? openScanResults(process.env.SCAN_RESULTS_DB ?? path.join(path.dirname(keyFile), "scan-results.sqlite"), {
        retentionDays: Number(process.env.SCAN_RESULTS_DAYS ?? 90),
        pageUrl: process.env.SCAN_RESULT_PAGE_URL ?? "https://enclaus.dev/app/scan/",
      })
    : undefined,
  concurrent: Number(process.env.SCAN_CONCURRENT ?? 2),
  maxWaiting: Number(process.env.SCAN_MAX_WAITING ?? 10),
});
const port = Number(process.env.SCAN_PORT ?? 8090);
server.listen(port, () => console.log(`kestrel scan api ${VERSION} on :${port}; relayer ${relayer.address}; pay to ${price.payTo}; price ${price.amount} units; holder discount ${discount ? `${discount.price} units for ${discount.minTokens} ${discount.tokenSymbol}` : "off"}; free scans ${freeScans ? `${freeScans.quota.perDay} a day for ${freeScans.minTokens} ${freeScans.tokenSymbol}` : "off"}; cross-chain ${near ? near.origins.map((o) => o.label).join(", ") : "off"}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));

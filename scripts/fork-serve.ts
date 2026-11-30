// Keeps a capped local copy of Robinhood Chain running on :18545 for manual UI testing, funds test
// accounts on it, and writes the upstream request count to .fork-used every few seconds.
// Stop it with Ctrl+C (or by killing the process); the count file shows what was used.
//
//   node scripts/fork-serve.ts --cap 200 --usdg <address> --eth <address> [--eth <address> ...]

import { writeFileSync } from "node:fs";
import { type Address, createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi, parseEther, parseUnits } from "viem";
import { USDG } from "../packages/escrow/src/index.ts";
import { startFork } from "./lib/fork.ts";

const args = process.argv.slice(2);
const values = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
const cap = Number(values("--cap")[0] ?? 200);
const USDG_SOURCE: Address = "0x6bEbb110c9BB93D529d1EAB51D44bcf49ae585D5"; // large ordinary holder, only used on the copy
const usedFile = new URL("../.fork-used", import.meta.url);

const fork = await startFork({ cap, blockFile: new URL("../.fork-block", import.meta.url) });
const chain = defineChain({ id: 4663, name: "robinhood-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [fork.url] } } });
const transport = http(fork.url);
const pub = createPublicClient({ chain, transport, pollingInterval: 50 });
const test = createTestClient({ chain, transport, mode: "anvil" });

for (const who of [...values("--eth"), ...values("--usdg"), USDG_SOURCE] as Address[]) await test.setBalance({ address: who, value: parseEther("1") });
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)"]);
await test.impersonateAccount({ address: USDG_SOURCE });
const source = createWalletClient({ chain, transport, account: USDG_SOURCE });
for (const who of values("--usdg") as Address[]) {
  await pub.waitForTransactionReceipt({ hash: await source.writeContract({ address: USDG, abi: erc20, functionName: "transfer", args: [who, parseUnits("50", 6)] }) });
}
await test.stopImpersonatingAccount({ address: USDG_SOURCE });

console.log(`fork ready on ${fork.url} at block ${fork.block}, cap ${cap}`);
const report = () => writeFileSync(usedFile, String(fork.used()));
report();
setInterval(report, 3000);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { report(); fork.stop(); process.exit(0); });

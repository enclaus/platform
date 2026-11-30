// A real paid scan against the live scan API, as an x402 client would do it. Spends real USDG.
//   node scripts/scan-api-pay.ts --key-file <file with a private key> --rpc-file web/.prod.vars \
//     [--url https://kestrel.enclaus.dev] [--case fixtures-heldout/open-mint] [--max 100000]
// It refuses to pay more than --max atomic units (default 0.10 USDG). Prints balances before and
// after, the scan result and the settle transaction, then replays the same payment to show it is
// refused. Never prints the key or the RPC URL.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, http, parseAbi, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (flag: string, fallback?: string) => {
  const index = process.argv.indexOf(flag);
  const value = index > 0 ? process.argv[index + 1] : fallback;
  if (value === undefined) throw new Error(`${flag} is required`);
  return value;
};
const url = arg("--url", "https://kestrel.enclaus.dev").replace(/\/$/, "");
const max = BigInt(arg("--max", "100000"));
const caseDir = path.resolve(ROOT, arg("--case", "fixtures-heldout/open-mint"));
const account = privateKeyToAccount(readFileSync(arg("--key-file"), "utf8").trim() as Hex);
const rpc = readFileSync(arg("--rpc-file"), "utf8").match(/^CHAIN_RPC_URL="?([^"\r\n]+)/m)?.[1];
if (!rpc) throw new Error("no CHAIN_RPC_URL in the rpc file");
const chain = createPublicClient({ transport: http(rpc) });
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const { condition, scenarioEth } = JSON.parse(readFileSync(path.join(caseDir, "case.json"), "utf8"));
const body = JSON.stringify({ source: readFileSync(path.join(caseDir, "Vulnerable.sol"), "utf8"), scenarioEth, condition });
const post = (headers: Record<string, string> = {}) => fetch(`${url}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const decode = (value: string | null) => (value ? JSON.parse(Buffer.from(value, "base64").toString("utf8")) : null);
const usdg = (n: bigint) => (Number(n) / 1e6).toFixed(6);

const first = await post();
const accept = decode(first.headers.get("payment-required"))?.accepts?.[0];
if (first.status !== 402 || !accept) throw new Error(`expected 402 with requirements, got ${first.status}`);
if (BigInt(accept.amount) > max) throw new Error(`price ${accept.amount} is above --max ${max}; not paying`);
const asset = accept.asset as Address;
const payTo = accept.payTo as Address;
const balances = async () => ({ payer: await chain.readContract({ address: asset, abi: erc20, functionName: "balanceOf", args: [account.address] }), payee: await chain.readContract({ address: asset, abi: erc20, functionName: "balanceOf", args: [payTo] }) });
const before = await balances();
console.log(`price ${usdg(BigInt(accept.amount))} USDG to ${payTo.slice(0, 6)}…${payTo.slice(-4)}; payer ${account.address.slice(0, 6)}…${account.address.slice(-4)} holds ${usdg(before.payer)}`);

const now = BigInt(Math.floor(Date.now() / 1000));
const authorization = { from: account.address, to: payTo, value: BigInt(accept.amount), validAfter: now - 30n, validBefore: now + BigInt(Math.min(accept.maxTimeoutSeconds ?? 120, 120)), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
const signature = await account.signTypedData({
  domain: { name: accept.extra.name, version: accept.extra.version, chainId: 4663, verifyingContract: asset },
  types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
  primaryType: "TransferWithAuthorization",
  message: authorization,
});
const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: accept, payload: { signature, authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } } })).toString("base64");

const started = Date.now();
const paid = await post({ "PAYMENT-SIGNATURE": header });
const result = await paid.json();
console.log(`status ${paid.status} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
console.log(JSON.stringify({ found: result.found, tried: result.tried, profile: result.profile, reason: result.reason, error: result.error, payment: decode(paid.headers.get("payment-response")) }, null, 2));
const after = await balances();
console.log(`payer ${usdg(before.payer)} -> ${usdg(after.payer)}, payee ${usdg(before.payee)} -> ${usdg(after.payee)}`);

const replay = await post({ "PAYMENT-SIGNATURE": header });
console.log(`replaying the same payment: ${replay.status} ${(await replay.json()).reason ?? ""}`);

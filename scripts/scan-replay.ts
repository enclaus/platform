// Replays the kinds of request an AI agent sends to the scan API (plain contract, wrong condition,
// its own Scenario that reverts or is not payable), through the real service: real compile, real
// Kestrel search on local anvil chains, real x402 checks. Only settlement is stubbed, so it costs $0.
// Needs forge + anvil.   node scripts/scan-replay.ts [--parallel 2] [--only reentrancy,open-mint]
import { readFileSync, readdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { type Address, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { searchExploit } from "../packages/kestrel/src/index.ts";
import { createScanService } from "../scan-api/src/service.ts";
import { CHAIN_ID, type PriceConfig, USDG, USDG_DOMAIN, encodeHeader } from "../scan-api/src/x402.ts";

const payTo: Address = "0x00000000000000000000000000000000000000aa";
const price: PriceConfig = { amount: 100_000n, payTo, asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const payer = privateKeyToAccount(generatePrivateKey());
const flag = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const parallel = Number(flag("--parallel") ?? 2);
const only = flag("--only")?.split(","); // case folder names, e.g. reentrancy,open-mint

async function paymentHeader() {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const authorization = { from: payer.address, to: payTo, value: 100_000n, validAfter: now - 10n, validBefore: now + 600n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const signature = await payer.signTypedData({
    domain: { ...USDG_DOMAIN, chainId: CHAIN_ID, verifyingContract: USDG },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  return encodeHeader({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:4663" }, payload: { signature, authorization: { ...authorization, value: "100000", validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } } });
}

/** The source without its `contract Scenario { ... }` block (brace-matched). */
function withoutScenario(source: string): string {
  const start = source.search(/\bcontract\s+Scenario\b/);
  if (start < 0) return source;
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(0, start) + source.slice(i + 1);
  }
  return source;
}

/** The contract the fixture's Scenario deploys first. */
const deployedName = (source: string) => source.slice(source.search(/\bcontract\s+Scenario\b/)).match(/new\s+(\w+)/)?.[1] ?? "";

interface Case { name: string; body: Record<string, unknown> }
const cases: Case[] = [];
for (const [folder, file] of [["fixtures", "Vulnerable.sol"], ["fixtures-heldout", "Vulnerable.sol"]] as const) {
  for (const name of readdirSync(folder, { withFileTypes: true }).filter((d) => d.isDirectory() && (!only || only.includes(d.name))).map((d) => d.name)) {
    const source = readFileSync(`${folder}/${name}/${file}`, "utf8");
    const meta = JSON.parse(readFileSync(`${folder}/${name}/case.json`, "utf8"));
    const plain = withoutScenario(source);
    const target = deployedName(source);
    cases.push({ name: `${name}: plain, nothing else`, body: { source: plain } });
    cases.push({ name: `${name}: plain, wrong condition`, body: { source: plain, condition: meta.condition.template === "role-taken" ? { template: "funds-leave", asset: { kind: "eth" } } : { template: "role-taken", getter: "owner()" } } });
    if (target) {
      // An agent's own Scenario whose payable constructor forwards ETH with transfer: reverts when the target cannot take ETH that way.
      cases.push({ name: `${name}: agent Scenario that may revert`, body: { source: `${plain}\ncontract Scenario { address public t; constructor() payable { t = address(new ${target}()); payable(t).transfer(msg.value); } function target() external view returns (address) { return t; } }`, scenarioEth: "5", condition: meta.condition } });
      cases.push({ name: `${name}: agent Scenario, not payable`, body: { source: `${plain}\ncontract Scenario { address public t; constructor() { t = address(new ${target}()); } function target() external view returns (address) { return t; } }`, condition: meta.condition } });
    }
  }
}

const server = createScanService({
  price,
  publicUrl: "http://127.0.0.1",
  relayer: "0x00000000000000000000000000000000000000cc",
  search: searchExploit,
  settle: async (payment) => ({ success: true, transaction: `0x${"00".repeat(32)}`, network: "eip155:4663", payer: payment.authorization.from }),
  concurrent: 2,
  maxWaiting: 10,
  log: () => {},
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/scan`;

const rows: string[] = [];
let index = 0;
async function worker() {
  while (index < cases.length) {
    const item = cases[index++];
    const started = Date.now();
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": await paymentHeader() }, body: JSON.stringify(item.body) });
    const body = await response.json().catch(() => ({}));
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const line = `${response.status} ${body.found === true ? "FOUND" : body.found === false ? "none " : "-    "} ${seconds.padStart(5)}s  ${item.name}${response.status !== 200 || !body.found ? `  -> ${String(body.reason ?? body.error ?? "").slice(0, 140)}` : ""}${body.summary ? "" : response.status === 200 ? "  (NO SUMMARY)" : ""}`;
    console.log(line);
    rows.push(line);
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
server.close();
const found = rows.filter((row) => row.includes("FOUND")).length;
console.log(`\n${found}/${rows.length} found; ${rows.filter((r) => !r.startsWith("200")).length} not 200`);

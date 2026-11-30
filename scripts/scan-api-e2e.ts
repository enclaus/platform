// End to end for Kestrel's paid scan API on a plain local chain ($0, no outside RPC):
// a mock token with USDG's EIP-712 domain and EIP-3009, the real scan API process settling payments
// on chain, and Kestrel scanning a real vulnerable contract.
//   node scripts/scan-api-e2e.ts
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi, parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { runCommand } from "../packages/runner/src/tools.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANVIL_PORT = 18555;
const API_PORT = 18090;
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};
const processes: ChildProcess[] = [];
const waitFor = async (url: string, init?: RequestInit) => {
  for (let i = 0; i < 200; i++) {
    try {
      await fetch(url, init);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`${url} did not start`);
};

try {
  // Local chain with Robinhood Chain's id.
  processes.push(spawn("anvil", ["--port", String(ANVIL_PORT), "--chain-id", "4663", "--silent"], { stdio: "ignore", windowsHide: true }));
  const rpc = `http://127.0.0.1:${ANVIL_PORT}`;
  await waitFor(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
  const chain = defineChain({ id: 4663, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 50 });
  const test = createTestClient({ chain, transport: http(rpc), mode: "anvil" });

  // Compile and deploy the mock token.
  const work = mkdtempSync(path.join(tmpdir(), "scan-e2e-"));
  writeFileSync(path.join(work, "foundry.toml"), '[profile.default]\nsrc = "src"\nout = "out"\nlibs = []\n');
  await import("node:fs").then((fs) => fs.mkdirSync(path.join(work, "src")));
  writeFileSync(path.join(work, "src", "Mock.sol"), readFileSync(path.join(ROOT, "scan-api/test/mock/MockGlobalDollar.sol"), "utf8"));
  const built = await runCommand("forge", ["build", "--root", work], { cwd: work, timeoutMs: 180_000 });
  if (built.code !== 0) throw new Error(`mock did not compile: ${built.stderr.slice(0, 500)}`);
  const artifact = JSON.parse(readFileSync(path.join(work, "out", "Mock.sol", "MockGlobalDollar.json"), "utf8"));
  const deployer = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(generatePrivateKey()) });
  await test.setBalance({ address: deployer.account.address, value: parseEther("10") });
  const deployHash = await deployer.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object as Hex });
  const token = (await pub.waitForTransactionReceipt({ hash: deployHash })).contractAddress as Address;
  const tokenAbi = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
  const balance = (who: Address) => pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [who] });

  // Payer with 1 USDG, a payee, and the API with its relayer funded with gas.
  const payer = privateKeyToAccount(generatePrivateKey());
  const poorPayer = privateKeyToAccount(generatePrivateKey());
  const payee = privateKeyToAccount(generatePrivateKey()).address;
  await pub.waitForTransactionReceipt({ hash: await deployer.writeContract({ address: token, abi: tokenAbi, functionName: "mint", args: [payer.address, 1_000_000n] }) });
  const keyFile = path.join(work, "relayer-key.txt");
  const relayerKey = generatePrivateKey();
  writeFileSync(keyFile, relayerKey);
  await test.setBalance({ address: privateKeyToAccount(relayerKey).address, value: parseEther("1") });
  processes.push(spawn(process.execPath, [path.join(ROOT, "scan-api/src/main.ts")], {
    env: { ...process.env, SCAN_PORT: String(API_PORT), SCAN_PUBLIC_URL: `http://127.0.0.1:${API_PORT}`, SCAN_PAY_TO: payee, SCAN_CHAIN_RPC_URL: rpc, SCAN_ASSET: token, SCAN_KEY_FILE: keyFile },
    stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  }));
  const api = `http://127.0.0.1:${API_PORT}`;
  await waitFor(`${api}/v1`);

  const source = readFileSync(path.join(ROOT, "fixtures-heldout/open-mint/Vulnerable.sol"), "utf8");
  const body = JSON.stringify({ source, condition: { template: "funds-leave", asset: { kind: "erc20" } } });
  const post = (headers: Record<string, string> = {}) => fetch(`${api}/v1/scan`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  // 1. No payment: 402 with the requirements.
  const first = await post();
  const required = JSON.parse(Buffer.from(first.headers.get("payment-required") ?? "", "base64").toString() || "{}");
  const accept = required.accepts?.[0];
  check(first.status === 402 && accept?.asset?.toLowerCase() === token.toLowerCase() && accept?.amount === "100000", "no payment: 402 with price 0.10 USDG and the token");

  // 2. Sign exactly what the 402 asked for, as an x402 client does.
  const sign = async (account: typeof payer) => {
    const latest = await pub.getBlock();
    const authorization = { from: account.address, to: accept.payTo as Address, value: BigInt(accept.amount), validAfter: latest.timestamp - 5n, validBefore: latest.timestamp + 110n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
    const signature = await account.signTypedData({
      domain: { name: accept.extra.name, version: accept.extra.version, chainId: 4663, verifyingContract: accept.asset },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization",
      message: authorization,
    });
    return Buffer.from(JSON.stringify({ x402Version: 2, accepted: accept, payload: { signature, authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } } })).toString("base64");
  };
  const header = await sign(payer);
  const started = Date.now();
  const paid = await post({ "PAYMENT-SIGNATURE": header });
  const result = await paid.json();
  const receipt = JSON.parse(Buffer.from(paid.headers.get("payment-response") ?? "", "base64").toString() || "{}");
  check(paid.status === 200 && result.found === true && /contract Exploit/.test(result.exploitSource ?? ""), `paid scan: Kestrel found the exploit (${result.tried} tries, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  check(receipt.success === true && /^0x[0-9a-f]{64}$/.test(receipt.transaction), "PAYMENT-RESPONSE carries the settle transaction");
  check((await balance(payee)) === 100_000n && (await balance(payer.address)) === 900_000n, "0.10 moved from payer to payee on chain");

  // 3. The same payment again: refused, nothing charged twice.
  const replay = await post({ "PAYMENT-SIGNATURE": header });
  check(replay.status === 402 && (await balance(payee)) === 100_000n, "replaying the same payment: refused, no second charge");

  // 4. A payer without funds: refused before any scan.
  const poor = await post({ "PAYMENT-SIGNATURE": await sign(poorPayer) });
  check(poor.status === 402 && (await poor.json()).reason === "insufficient_funds", "payer without USDG: 402 insufficient_funds");
} catch (error) {
  check(false, (error as Error).message);
} finally {
  processes.forEach((child) => child.kill());
  console.log(failures === 0 ? "scan api end to end passed" : `${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

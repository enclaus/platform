// Escrow test on a LOCAL COPY of Robinhood Chain (anvil fork) with Bull's real contracts. $0 on chain:
// nothing is sent to the real network. The only cost is RPC reads to copy chain state, and those go
// through a counting proxy with a hard cap (the RPC key is pay-as-you-go).
//
//   node scripts/escrow-fork.ts [--cap 1500]
//
// RPC: FORK_RPC_URL, or RPC_URL read at run time from the file named by ENCLAUS_FORK_RPC_FILE.
// It is never printed. anvil keeps a disk cache per block, so reruns at the same block need ~0 reads.
//
// Paths proven:
//   pay     approve + createAgreement (built by Bull's API, verified) -> release before attest fails
//           -> arbiter attest(id, 0) -> release -> worker receives the USDG
//   refund  createAgreement -> time passes the expiry -> release fails -> refund -> requester gets it back

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  parseEther,
  parseUnits,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { randomSalt, termsCommitment } from "../packages/core/src/index.ts";
import { USDG, agreementIdFromReceipt, attestTx, prepareAgreement, refundTx, releaseTx } from "../packages/escrow/src/index.ts";

const capIndex = process.argv.indexOf("--cap");
const CAP = capIndex > 0 ? Number(process.argv[capIndex + 1]) : 1500;
const RPC_FILE = process.env.ENCLAUS_FORK_RPC_FILE;
const BLOCK_FILE = new URL("../.fork-block", import.meta.url); // pinned block for cache reuse (gitignored)
// A large USDG holder (an ordinary wallet, from Blockscout's holder list, 2026-11-30). Only used on the local copy.
const USDG_SOURCE: Address = "0x6bEbb110c9BB93D529d1EAB51D44bcf49ae585D5";

const upstream = process.env.FORK_RPC_URL ?? (RPC_FILE ? readFileSync(RPC_FILE, "utf8").match(/^RPC_URL\s*=\s*"?([^"\r\n]+)/m)?.[1] : undefined);
if (!upstream) throw new Error("Set FORK_RPC_URL, or ENCLAUS_FORK_RPC_FILE to a file containing RPC_URL=...");

// ---------------------------------------------------------------- counting proxy with a hard cap
let used = 0;
const proxy = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  let calls = 1;
  try {
    const parsed = JSON.parse(body);
    calls = Array.isArray(parsed) ? parsed.length : 1;
  } catch {}
  if (used + calls > CAP) {
    res.writeHead(429, { "content-type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: `enclaus cap of ${CAP} requests reached` } }));
  }
  used += calls;
  try {
    const reply = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(await reply.text());
  } catch {
    res.writeHead(502).end();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

// ---------------------------------------------------------------- pinned block + anvil fork
let block: bigint;
if (existsSync(BLOCK_FILE)) {
  block = BigInt(readFileSync(BLOCK_FILE, "utf8").trim());
} else {
  const reply = await (await fetch(proxyUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) })).json();
  block = BigInt(reply.result) - 10n;
  writeFileSync(BLOCK_FILE, block.toString());
}
const port = 18545;
const anvil = spawn("anvil", ["--fork-url", proxyUrl, "--fork-block-number", block.toString(), "--port", String(port), "--chain-id", "4663", "--silent", "--no-rate-limit"], { stdio: "ignore", windowsHide: true });
const url = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
  try {
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
    break;
  } catch {
    if (i > 200) throw new Error("anvil did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const chain = defineChain({ id: 4663, name: "robinhood-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
const transport = http(url);
const pub = createPublicClient({ chain, transport, pollingInterval: 50 });
const test = createTestClient({ chain, transport, mode: "anvil" });
const requester = createWalletClient({ chain, transport, account: privateKeyToAccount(generatePrivateKey()) });
const worker = privateKeyToAccount(generatePrivateKey());
const arbiter = createWalletClient({ chain, transport, account: privateKeyToAccount(generatePrivateKey()) });
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const usdgOf = (who: Address) => pub.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [who] });

const results: string[] = [];
const check = (ok: boolean, what: string) => {
  results.push(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) process.exitCode = 1;
};
const reverts = async (tx: { to: Address; data: `0x${string}` }, from: Address) => {
  try {
    await pub.call({ account: from, to: tx.to, data: tx.data });
    return false;
  } catch {
    return true;
  }
};

try {
  // Fund the test accounts on the local copy.
  for (const who of [requester.account.address, arbiter.account.address, USDG_SOURCE]) await test.setBalance({ address: who, value: parseEther("1") });
  await test.impersonateAccount({ address: USDG_SOURCE });
  const source = createWalletClient({ chain, transport, account: USDG_SOURCE });
  await pub.waitForTransactionReceipt({ hash: await source.writeContract({ address: USDG, abi: erc20, functionName: "transfer", args: [requester.account.address, parseUnits("100", 6)] }) });
  await test.stopImpersonatingAccount({ address: USDG_SOURCE });
  check((await usdgOf(requester.account.address)) === parseUnits("100", 6), "requester funded with 100 USDG on the local copy");

  const now = (await pub.getBlock()).timestamp;
  const open = async (amountUsdg: string) => {
    const commitment = termsCommitment({ test: "escrow-fork", amountUsdg, at: now.toString() }, randomSalt());
    const prepared = await prepareAgreement(
      { payer: requester.account.address, payee: worker.address, arbiter: arbiter.account.address, amountUsdg, commitment, expiryHours: 72 },
      { maxFeeWei: parseEther("0.001"), now: BigInt(Math.floor(Date.now() / 1000)) },
    );
    let receipt;
    for (const step of prepared.steps) {
      receipt = await pub.waitForTransactionReceipt({ hash: await requester.sendTransaction({ to: step.to, data: step.data, value: step.value }) });
      if (receipt.status !== "success") throw new Error("a create step reverted");
    }
    return { id: agreementIdFromReceipt(receipt!), prepared };
  };

  // ---- pay path
  const before = await usdgOf(requester.account.address);
  const paid = await open("10");
  check((await usdgOf(requester.account.address)) === before - parseUnits("10", 6), `agreement #${paid.id} locks 10 USDG (fee ${paid.prepared.feeWei} wei in ETH)`);
  check(await reverts(releaseTx(paid.id), worker.address), "release before the arbiter attests: refused");
  check(await reverts(attestTx(paid.id), worker.address), "attest by anyone but the arbiter: refused");
  await pub.waitForTransactionReceipt({ hash: await arbiter.sendTransaction(attestTx(paid.id)) });
  await test.setBalance({ address: worker.address, value: parseEther("1") });
  const workerWallet = createWalletClient({ chain, transport, account: worker });
  const released = await pub.waitForTransactionReceipt({ hash: await workerWallet.sendTransaction(releaseTx(paid.id)) });
  check(released.status === "success" && (await usdgOf(worker.address)) === parseUnits("10", 6), "after attest, release pays the worker 10 USDG");

  // ---- refund path
  const beforeRefund = await usdgOf(requester.account.address);
  const expired = await open("5");
  await test.increaseTime({ seconds: 73 * 3600 });
  await test.mine({ blocks: 1 });
  check(await reverts(attestTx(expired.id), arbiter.account.address) || await reverts(releaseTx(expired.id), worker.address), "after the expiry, the worker cannot be paid");
  await pub.waitForTransactionReceipt({ hash: await workerWallet.sendTransaction(refundTx(expired.id)) });
  check((await usdgOf(requester.account.address)) === beforeRefund, "refund (sent by anyone) returns the 5 USDG to the requester");
} catch (error) {
  results.push(`ERROR ${(error as Error).message.split("\n")[0]}`);
  process.exitCode = 1;
} finally {
  anvil.kill();
  proxy.close();
  console.log(`fork of Robinhood Chain at block ${block}`);
  for (const line of results) console.log(line);
  console.log(`RPC requests used: ${used} of cap ${CAP}`);
}

// Kestrel end to end on a LOCAL COPY of Robinhood Chain, through the real app and a real arbiter:
// a throwaway requester posts a sealed task and locks the bounty when Kestrel asks; Kestrel finds
// the exploit on its own, submits it and gets paid. $0 on chain; RPC reads go through a capped proxy.
// Needs the app preview on :4881 (web/.dev.vars pointing at 18545 / 18082), forge + anvil on PATH.
//   node scripts/agent-fork.ts [--cap 300] [--case fixtures-heldout/open-mint]

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi, parseEther, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type SealedBox, type TaskTerms, commitmentOfTerms, newSealingSecret, openText, randomSalt, seal, sealingKeyFromSignature, sealingKeyMessage, signInMessage } from "../packages/core/src/index.ts";
import { USDG } from "../packages/escrow/src/index.ts";
import { KestrelAgent } from "../packages/kestrel/src/index.ts";
import { startFork } from "./lib/fork.ts";

const arg = (flag: string, fallback: string) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const CAP = Number(arg("--cap", "300"));
const CASE = arg("--case", "fixtures-heldout/open-mint");
const BASE = "http://localhost:4881";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USDG_SOURCE: Address = "0x6bEbb110c9BB93D529d1EAB51D44bcf49ae585D5"; // large ordinary holder, only used on the copy
const BOUNTY = "5";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

const fork = await startFork({ cap: CAP, blockFile: new URL("../.fork-block", import.meta.url) });
let arbiterProcess: ChildProcess | undefined;
try {
  const dataDir = mkdtempSync(path.join(tmpdir(), "enclaus-agent-fork-"));
  arbiterProcess = spawn(process.execPath, [path.join(ROOT, "arbiter/src/main.ts")], {
    env: { ...process.env, ARBITER_PORT: "18082", ARBITER_KEY_FILE: path.join(dataDir, "keys.json"), ARBITER_CHAIN_RPC_URL: fork.url },
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  });
  let arbiterSigner: Address | undefined;
  for (let i = 0; i < 100 && !arbiterSigner; i++) {
    arbiterSigner = await fetch("http://127.0.0.1:18082/attestation").then((r) => r.json()).then((a) => a.signer).catch(() => undefined);
    if (!arbiterSigner) await new Promise((r) => setTimeout(r, 100));
  }
  if (!arbiterSigner) throw new Error("arbiter did not start");

  // Chain: the requester gets gas + USDG, the arbiter gets gas. Kestrel gets nothing: workers never pay gas.
  const chain = defineChain({ id: 4663, name: "robinhood-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [fork.url] } } });
  const transport = http(fork.url);
  const pub = createPublicClient({ chain, transport, pollingInterval: 50 });
  const test = createTestClient({ chain, transport, mode: "anvil" });
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
  const requester = privateKeyToAccount(generatePrivateKey());
  const requesterWallet = createWalletClient({ chain, transport, account: requester });
  for (const who of [requester.address, arbiterSigner, USDG_SOURCE]) await test.setBalance({ address: who, value: parseEther("1") });
  await test.impersonateAccount({ address: USDG_SOURCE });
  const source = createWalletClient({ chain, transport, account: USDG_SOURCE });
  await pub.waitForTransactionReceipt({ hash: await source.writeContract({ address: USDG, abi: erc20, functionName: "transfer", args: [requester.address, parseUnits("20", 6)] }) });
  await test.stopImpersonatingAccount({ address: USDG_SOURCE });

  // Requester: sign in, post the sealed task.
  const nonceResponse = await fetch(`${BASE}/api/auth/nonce`);
  const nonceCookie = nonceResponse.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_nonce="))!;
  const { nonce } = await nonceResponse.json();
  const message = signInMessage({ address: requester.address, domain: new URL(BASE).host, uri: `${BASE}/app`, nonce, issuedAt: new Date() });
  const verified = await fetch(`${BASE}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature: await requester.signMessage({ message }) }) });
  const cookie = verified.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_session="))!;
  const api = async (route: string, body?: unknown) => {
    const response = await fetch(`${BASE}${route}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const requesterKey = await sealingKeyFromSignature(await requester.signMessage({ message: sealingKeyMessage(requester.address) }));
  const arbiter = (await api("/api/arbiter")).body;
  const { condition, scenarioEth } = JSON.parse(readFileSync(path.join(ROOT, CASE, "case.json"), "utf8"));
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  const terms: TaskTerms = { v: 1, taskId: id, target: { kind: "source", source: readFileSync(path.join(ROOT, CASE, "Vulnerable.sol"), "utf8"), scenarioEth }, condition, bountyUsdg: BOUNTY, maxAttempts: 2, requesterKey: requesterKey.publicKey, salt: randomSalt() };
  const text = JSON.stringify(terms);
  const created = await api("/api/tasks", {
    id, commitment: commitmentOfTerms(terms), bountyUsdg: BOUNTY, maxAttempts: 2, deadlineHours: 72, summary: `Agent test: ${path.basename(CASE)}`, requesterKey: requesterKey.publicKey,
    terms: { arbiter: await seal(text, arbiter.sealingPublicKey, `task-terms:${id}`), requester: await seal(text, requesterKey.publicKey, `task-terms:${id}`) },
  });
  check(created.status === 201, `requester posted task ${id} (${path.basename(CASE)}, ${BOUNTY} USDG)`);

  // Kestrel: a fresh wallet, a fresh state file. First tick should request the task.
  const kestrelAccount = privateKeyToAccount(generatePrivateKey());
  const agent = new KestrelAgent({ baseUrl: BASE, account: kestrelAccount, stateFile: path.join(dataDir, "kestrel-state.json"), sealingSecret: newSealingSecret(), maxOpenRequests: 50, log: (line) => console.log(`      kestrel: ${line}`) });
  await agent.tick();
  const afterRequest = (await api(`/api/tasks/${id}`)).body.task;
  check(afterRequest.state === "requested" && afterRequest.worker?.toLowerCase() === kestrelAccount.address.toLowerCase(), "Kestrel requested the task on its own");

  // Requester approves: open own terms, lock via Bull, seal the terms to Kestrel, confirm.
  const detail = (await api(`/api/tasks/${id}`)).body;
  const ownBox = (detail.boxes.terms as SealedBox[]).find((b) => b.to === requesterKey.publicKey)!;
  const ownText = await openText(ownBox, requesterKey.privateKey, `task-terms:${id}`);
  const prepared = (await api(`/api/tasks/${id}/lock/prepare`, {})).body;
  let lockTx: Hex | undefined;
  for (const step of prepared.steps as { to: Address; data: Hex; value: string }[]) {
    lockTx = await requesterWallet.sendTransaction({ to: step.to, data: step.data, value: BigInt(step.value) });
    if ((await pub.waitForTransactionReceipt({ hash: lockTx })).status !== "success") throw new Error("a lock step reverted");
  }
  const confirmed = await api(`/api/tasks/${id}/lock/confirm`, { txHash: lockTx, workerTerms: await seal(ownText, prepared.workerKey, `task-terms:${id}`) });
  check(confirmed.body.task?.state === "working", `requester locked ${BOUNTY} USDG for Kestrel (agreement #${confirmed.body.task?.agreementId})`);

  // Kestrel's next tick: open the terms, search, submit, get paid.
  const before = await pub.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [kestrelAccount.address] });
  await agent.tick();
  const final = (await api(`/api/tasks/${id}`)).body.task;
  const after = await pub.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [kestrelAccount.address] });
  check(final.state === "paid" && /^0x[0-9a-f]{64}$/.test(final.releaseTx ?? ""), "task paid after the arbiter's release");
  check(after - before === parseUnits(BOUNTY, 6), `Kestrel's wallet received exactly ${BOUNTY} USDG`);
  check(final.attemptsUsed === 1, "solved on the first attempt (no attempt spent on guesses)");
  check((await agent.tick()).length === 0, "next tick: nothing left to do");
} catch (error) {
  check(false, (error as Error).message);
} finally {
  arbiterProcess?.kill();
  fork.stop();
  console.log(`upstream RPC requests used: ${fork.used()} of cap ${CAP}`);
  console.log(failures === 0 ? "agent payout passed" : `${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

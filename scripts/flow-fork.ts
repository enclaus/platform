// The whole task flow on a LOCAL COPY of Robinhood Chain, through the real app and a real arbiter:
//   post -> request -> lock (Bull agreement, built by Bull's API) -> confirm -> submit exploit
//   -> signed verdict -> arbiter attest + release -> "paid", and the worker holds the USDG.
// Plus: a fixed contract gives condition-false (attempt used, still working, money stays locked),
// and /settle on a paid task is a harmless no-op.
//
// $0 on chain. RPC reads to copy chain state go through a counting proxy with a hard cap.
// Needs: the app preview running (port 4881, CHAIN_RPC_URL + ARBITER_URL in web/.dev.vars pointing at
// 18545 / 18082), forge + anvil on PATH, nothing else on 18082 / 18545.
//
//   node scripts/flow-fork.ts [--cap 400] [http://localhost:4881]

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi, parseEther, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../packages/escrow/src/index.ts";
import { signInMessage } from "../web/lib/auth.ts";
import { commitmentOfTerms, generateKeyPair, newTaskIdForTests, randomSalt, seal, type TaskTerms } from "./lib/e2e-helpers.ts";
import { startFork } from "./lib/fork.ts";

const capIndex = process.argv.indexOf("--cap");
const CAP = capIndex > 0 ? Number(process.argv[capIndex + 1]) : 400;
const base = process.argv.slice(2).find((a) => a.startsWith("http")) ?? "http://localhost:4881";
const host = new URL(base).host;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (name: string, file: string) => readFileSync(path.join(ROOT, "fixtures", name, file), "utf8");
const USDG_SOURCE: Address = "0x6bEbb110c9BB93D529d1EAB51D44bcf49ae585D5"; // large ordinary holder, only used on the copy
const ARBITER_PORT = 18082;

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

const fork = await startFork({ cap: CAP, blockFile: new URL("../.fork-block", import.meta.url) });
let arbiterProcess: ChildProcess | undefined;

try {
  // ---- arbiter, settling on the local copy
  const dataDir = mkdtempSync(path.join(tmpdir(), "enclaus-flow-"));
  arbiterProcess = spawn(process.execPath, [path.join(ROOT, "arbiter/src/main.ts")], {
    env: { ...process.env, ARBITER_PORT: String(ARBITER_PORT), ARBITER_KEY_FILE: path.join(dataDir, "keys.json"), ARBITER_CHAIN_RPC_URL: fork.url },
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  });
  let attestation: { signer: Address; sealingPublicKey: string } | undefined;
  for (let i = 0; i < 100 && !attestation; i++) {
    attestation = await fetch(`http://127.0.0.1:${ARBITER_PORT}/attestation`).then((r) => r.json()).catch(() => undefined);
    if (!attestation) await new Promise((r) => setTimeout(r, 100));
  }
  if (!attestation) throw new Error("arbiter did not start");

  // ---- chain: fund the arbiter (gas), the requester (gas + USDG) and the worker (gas)
  const chain = defineChain({ id: 4663, name: "robinhood-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [fork.url] } } });
  const transport = http(fork.url);
  const pub = createPublicClient({ chain, transport, pollingInterval: 50 });
  const test = createTestClient({ chain, transport, mode: "anvil" });
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
  const usdgOf = (who: Address) => pub.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [who] });

  const requesterAccount = privateKeyToAccount(generatePrivateKey());
  const workerAccount = privateKeyToAccount(generatePrivateKey());
  const requesterWallet = createWalletClient({ chain, transport, account: requesterAccount });
  for (const who of [requesterAccount.address, workerAccount.address, attestation.signer, USDG_SOURCE]) await test.setBalance({ address: who, value: parseEther("1") });
  await test.impersonateAccount({ address: USDG_SOURCE });
  const source = createWalletClient({ chain, transport, account: USDG_SOURCE });
  await pub.waitForTransactionReceipt({ hash: await source.writeContract({ address: USDG, abi: erc20, functionName: "transfer", args: [requesterAccount.address, parseUnits("50", 6)] }) });
  await test.stopImpersonatingAccount({ address: USDG_SOURCE });

  // ---- app sessions
  async function signIn(account: ReturnType<typeof privateKeyToAccount>) {
    const nonceResponse = await fetch(`${base}/api/auth/nonce`);
    const nonceCookie = nonceResponse.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_nonce="))!;
    const { nonce } = await nonceResponse.json();
    const message = signInMessage({ address: account.address, domain: host, uri: `${base}/app`, nonce, issuedAt: new Date() });
    const response = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature: await account.signMessage({ message }) }) });
    return response.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_session="))!;
  }
  const api = async (route: string, cookie: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const requester = await signIn(requesterAccount);
  const worker = await signIn(workerAccount);
  const requesterKeys = await generateKeyPair();
  const workerKeys = await generateKeyPair();
  const arbiterKeys = (await api("/api/arbiter", requester)).body;
  check(arbiterKeys.signer === attestation.signer, "the app uses the arbiter started by this test");

  /** Posts a task on one fixture variant, gets it requested, locked and confirmed. Returns its id. */
  async function lockedTask(variant: "Vulnerable" | "Safe", bounty: string) {
    const id = newTaskIdForTests();
    const { condition, scenarioEth } = JSON.parse(fixture("reentrancy", "case.json"));
    const terms: TaskTerms = { v: 1, taskId: id, target: { kind: "source", source: fixture("reentrancy", `${variant}.sol`), scenarioEth }, condition, bountyUsdg: bounty, maxAttempts: 2, requesterKey: requesterKeys.publicKey, salt: randomSalt() };
    const text = JSON.stringify(terms);
    const created = await api("/api/tasks", requester, {
      id, commitment: commitmentOfTerms(terms), bountyUsdg: bounty, maxAttempts: 2, deadlineHours: 72, summary: `flow-fork ${variant}`, requesterKey: requesterKeys.publicKey,
      terms: { arbiter: await seal(text, arbiterKeys.sealingPublicKey, `task-terms:${id}`), requester: await seal(text, requesterKeys.publicKey, `task-terms:${id}`) },
    });
    if (created.status !== 201) throw new Error(`create failed: ${created.body.error}`);
    await api(`/api/tasks/${id}/request`, worker, { workerKey: workerKeys.publicKey });
    const prepared = await api(`/api/tasks/${id}/lock/prepare`, requester, {});
    if (prepared.status !== 200) throw new Error(`prepare failed: ${prepared.body.error}`);
    let lockTx: Hex | undefined;
    for (const step of prepared.body.steps as { to: Address; data: Hex; value: string }[]) {
      lockTx = await requesterWallet.sendTransaction({ to: step.to, data: step.data, value: BigInt(step.value) });
      if ((await pub.waitForTransactionReceipt({ hash: lockTx })).status !== "success") throw new Error("a lock step reverted");
    }
    const confirmed = await api(`/api/tasks/${id}/lock/confirm`, requester, { txHash: lockTx, workerTerms: await seal(text, workerKeys.publicKey, `task-terms:${id}`) });
    check(confirmed.body.task?.state === "working" && confirmed.body.task.lockTx === lockTx, `${variant}: bounty locked on chain, server verified it (agreement #${confirmed.body.task?.agreementId})`);
    return id;
  }
  const submit = async (id: string, attempt: number) =>
    api(`/api/tasks/${id}/submit`, worker, { exploit: await seal(fixture("reentrancy", "Exploit.sol"), arbiterKeys.sealingPublicKey, `exploit:${id}:${attempt}`) });

  // ---- pay path
  const workerBefore = await usdgOf(workerAccount.address);
  const payId = await lockedTask("Vulnerable", "10");
  const paid = await submit(payId, 1);
  check(paid.body.verdict?.outcome === "condition-true", `exploit works: signed condition-true verdict (${paid.status})`);
  check(paid.body.task?.state === "paid" && /^0x[0-9a-f]{64}$/.test(paid.body.task.releaseTx ?? ""), `task paid after the arbiter's release tx${paid.body.pending ? ` (pending: ${paid.body.pending})` : ""}`);
  check((await usdgOf(workerAccount.address)) - workerBefore === parseUnits("10", 6), "worker received exactly 10 USDG");
  const again = await api(`/api/tasks/${payId}/settle`, worker, {});
  check(again.status === 200 && again.body.task.state === "paid", "settle on a paid task: no-op");

  // ---- miss path
  const missId = await lockedTask("Safe", "5");
  const requesterBeforeMiss = await usdgOf(requesterAccount.address);
  const missed = await submit(missId, 1);
  check(missed.body.verdict?.outcome === "condition-false" && missed.body.task?.state === "working" && missed.body.task.attemptsUsed === 1, "fixed contract: condition-false, attempt used, still working");
  check((await usdgOf(requesterAccount.address)) === requesterBeforeMiss, "no money moved on a miss");
  check((await api(`/api/tasks/${missId}/settle`, worker, {})).status === 202, "settle without a true verdict: refused (202, nothing sent)");
} catch (error) {
  check(false, (error as Error).message);
} finally {
  arbiterProcess?.kill();
  fork.stop();
  console.log(`upstream RPC requests used: ${fork.used()} of cap ${CAP}`);
  console.log(failures === 0 ? "full flow passed" : `${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

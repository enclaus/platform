// A guided real run on enclaus.dev: you post and lock a small task from your own wallet in the
// browser, and this script does everything else. It checks that the arbiter, your wallet and
// Kestrel are ready, copies the test contract to your clipboard, opens the right pages, and runs
// Kestrel (this PC) until the payout lands on chain.
//
//   node scripts/real-run.ts [--bounty 1] [--check-only]      (or double-click run-real-task.cmd)
//
// Real money: the bounty (default 1 USDG) goes from your wallet into Bull's escrow and, when Kestrel
// solves the task, to Kestrel's wallet (ours). Bull charges 0.5% (at least $0.05) in ETH, plus gas.
// Reads web/.prod.vars (your Alchemy RPC and wallet); nothing secret is printed. Your wallet key never
// touches this script: you sign in the browser.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, formatEther, formatUnits, http, parseAbi, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDG } from "../packages/escrow/src/index.ts";
import { KestrelAgent } from "../packages/kestrel/src/index.ts";
import { loadSealingSecretFile, sealingSecretCreatedNotice } from "../packages/core/src/secret-file.ts";

const SITE = "https://enclaus.dev";
const EXPLORER = "https://robinhoodchain.blockscout.com";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CASE = path.join(ROOT, "fixtures", "unprotected-init");
const bountyIndex = process.argv.indexOf("--bounty");
const BOUNTY = bountyIndex > 0 ? process.argv[bountyIndex + 1] : "1";
const CHECK_ONLY = process.argv.includes("--check-only");

const line = (text = "") => console.log(text);
const step = (text: string) => console.log(`\n== ${text}`);
const ok = (good: boolean, text: string) => {
  console.log(`  ${good ? "OK     " : "PROBLEM"}  ${text}`);
  return good;
};
const openInBrowser = (url: string) => {
  try {
    // Not "cmd /c start": cmd treats the "&" in a link as a new command and cuts the link short
    // (that lost the pre-filled condition once). rundll32 hands the whole link to the browser.
    spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // not on Windows: the URL is printed anyway
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- settings
const varsFile = path.join(ROOT, "web", ".prod.vars");
if (!existsSync(varsFile)) throw new Error("web/.prod.vars is missing (it holds CHAIN_RPC_URL and ALLOWED_WALLETS)");
const vars = Object.fromEntries(
  readFileSync(varsFile, "utf8").split(/\r?\n/).map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m![1], m![2].trim().replace(/^"|"$/g, "")]),
);
const rpcUrl = vars.CHAIN_RPC_URL;
const yourWallet = (vars.ALLOWED_WALLETS ?? "").split(",")[0]?.trim() as Address;
const keyFile = path.join(ROOT, "packages", "kestrel", ".data", "agent-key.txt");

const client = createPublicClient({ transport: http(rpcUrl) });
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const usdgOf = (who: Address) => client.readContract({ address: USDG, abi: erc20, functionName: "balanceOf", args: [who] });

// ---------------------------------------------------------------- 1. checks
step("1. Checking everything is ready");
let ready = true;
ready = ok(/^https:\/\//.test(rpcUrl ?? ""), "your Alchemy RPC is set in web/.prod.vars") && ready;
ready = ok(/^0x[0-9a-fA-F]{40}$/.test(yourWallet ?? ""), `your wallet: ${yourWallet ?? "missing"} (first entry of ALLOWED_WALLETS)`) && ready;
ready = ok(existsSync(keyFile), "Kestrel's wallet key exists on this PC") && ready;
if (!ready) process.exit(1);

const kestrel = privateKeyToAccount(readFileSync(keyFile, "utf8").trim() as Hex);
const tools = ["forge", "anvil"].every((tool) => {
  try {
    execFileSync(tool, ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
});
ready = ok(tools, "Foundry (forge, anvil) is installed, so Kestrel can check exploits here") && ready;

const arbiter = (await fetch(`${SITE}/api/arbiter`).then((r) => (r.ok ? r.json() : null)).catch(() => null)) as { mode: string; signer: Address } | null;
ready = ok(arbiter !== null, `enclaus.dev reaches the arbiter${arbiter ? ` (${arbiter.mode}, signer ${arbiter.signer})` : ""}`) && ready;
if (!arbiter) process.exit(1);

// Gas: attest + release by the arbiter; approve + create by you. ~300k gas each side, doubled for safety.
const gasPrice = await client.getGasPrice();
const needEth = gasPrice * 600_000n;
const arbiterEth = await client.getBalance({ address: arbiter.signer });
ready = ok(arbiterEth >= needEth, `arbiter has ETH for gas: ${formatEther(arbiterEth)} ETH (needs about ${formatEther(needEth)})`) && ready;
if (arbiterEth < needEth) line(`           send a little ETH on Robinhood Chain to ${arbiter.signer}`);

const yourEth = await client.getBalance({ address: yourWallet });
const yourUsdg = await usdgOf(yourWallet);
const feeEthGuess = parseUnits("0.0001", 18); // Bull's fee is $0.05 minimum, paid in ETH; this is a generous guess
ready = ok(yourEth >= needEth + feeEthGuess, `your wallet has ETH for the fee and gas: ${formatEther(yourEth)} ETH`) && ready;
ready = ok(yourUsdg >= parseUnits(BOUNTY, 6), `your wallet has USDG for the bounty: ${formatUnits(yourUsdg, 6)} USDG (bounty ${BOUNTY})`) && ready;
const kestrelBefore = await usdgOf(kestrel.address);
line(`  info     Kestrel's wallet ${kestrel.address} holds ${formatUnits(kestrelBefore, 6)} USDG now`);

if (!ready) {
  line("\nFix the PROBLEM lines above, then run this again.");
  process.exit(1);
}
if (CHECK_ONLY) {
  line("\nAll set. Run without --check-only to start.");
  process.exit(0);
}

// ---------------------------------------------------------------- 2. you post the task
step("2. Post the task (in your browser)");
const source = readFileSync(path.join(CASE, "Vulnerable.sol"), "utf8");
try {
  execFileSync("clip", { input: source, windowsHide: true });
  line("  The test contract is on your clipboard.");
} catch {
  line(`  Copy the test contract from ${path.join(CASE, "Vulnerable.sol")}`);
}
// The form opens already filled in for this test (summary, condition, bounty, attempts); only the
// contract source is pasted, because sealed content never goes into a link.
const postUrl = `${SITE}/app/post?${new URLSearchParams({
  summary: "Test run: replaceable owner (Enclaus pilot)",
  template: "role-taken",
  getter: "owner()",
  scenarioEth: "0",
  bounty: BOUNTY,
  attempts: "1",
})}`;
line(`  Opening the post form, already filled in. Sign in with ${yourWallet}, then:`);
line("    1. Click into 'Solidity source' and paste (Ctrl+V).");
line(`    2. Check: condition 'Role taken', view owner(), bounty ${BOUNTY}, attempts 1.`);
line('    3. Press "Seal and publish". No money moves yet.');
line(`  (If the page opened empty: ${postUrl})`);
openInBrowser(postUrl);

// ---------------------------------------------------------------- 3. Kestrel runs until paid
step("3. Kestrel is watching enclaus.dev (Ctrl+C to stop; it is safe to run again)");
const secretFile = path.join(ROOT, "packages", "kestrel", ".data", "sealing-secret.txt");
const sealing = await loadSealingSecretFile(secretFile, { create: true, address: kestrel.address });
if (sealing.created) line(`  ${sealingSecretCreatedNotice(secretFile)}`);
const agent = new KestrelAgent({
  baseUrl: SITE,
  account: kestrel,
  sealingSecret: sealing.secret,
  stateFile: path.join(ROOT, "packages", "kestrel", ".data", "state-enclaus.dev.json"),
  maxOpenRequests: 1,
});
let taskId: string | null = null;
let told = "";
const tell = (key: string, text: string) => {
  if (told === key) return;
  told = key;
  line(`  ${new Date().toLocaleTimeString()}  ${text}`);
};

for (;;) {
  let actions: string[] = [];
  try {
    actions = await agent.tick();
  } catch (error) {
    tell(`error:${(error as Error).message}`, `could not reach enclaus.dev (${(error as Error).message}); retrying`);
  }
  for (const action of actions) line(`  ${new Date().toLocaleTimeString()}  kestrel: ${action}`);
  // The newest task from your wallet that Kestrel holds (also found again after a restart).
  if (!taskId) {
    const mine = await agent.workTasks().catch(() => []);
    // Only a task posted in the last 2 hours: older unfinished ones (e.g. waiting for a refund) are not this run's.
    const recent = (task: { createdAt?: number }) => Number(task.createdAt ?? 0) * 1000 > Date.now() - 2 * 3600_000;
    taskId = mine.find((task) => task.requester.toLowerCase() === yourWallet.toLowerCase() && recent(task as { createdAt?: number }) && !["paid", "refunded", "cancelled", "exhausted"].includes(task.state))?.id ?? null;
  }
  if (!taskId) {
    tell("waiting-post", "waiting for your task to appear...");
  } else {
    const task = (await fetch(`${SITE}/api/tasks/${taskId}`).then((r) => r.json()).catch(() => null))?.task;
    if (task?.state === "requested") {
      // Use the bounty the task really has: the form starts at 10, which is easy to miss.
      const bounty = String(task.bountyUsdg);
      const balance = await usdgOf(yourWallet).catch(() => null);
      if (balance !== null && balance < parseUnits(bounty, 6)) {
        tell("too-big", `STOP: task ${taskId} has a ${bounty} USDG bounty but your wallet holds ${formatUnits(balance, 6)} USDG, so the lock would fail. Do not approve. On the task page press "Cancel task", then run this again and post with a smaller bounty.`);
      } else {
        if (told !== "approve") openInBrowser(`${SITE}/app/tasks/${taskId}`);
        tell("approve", `Kestrel asked for task ${taskId}. In the page that just opened, press "Approve and lock ${Number(bounty).toFixed(2)} USDG" and confirm the two wallet transactions.`);
      }
    } else if (task?.state === "working") {
      tell("working", "locked. Kestrel is opening the sealed terms and searching (about a minute)...");
    } else if (task?.state === "checking") {
      tell("checking", 'the arbiter said "condition true"; the payout is being sent...');
    } else if (task?.state === "paid") {
      const kestrelAfter = await usdgOf(kestrel.address);
      step("Done: paid on chain");
      line(`  Lock tx:     ${EXPLORER}/tx/${task.lockTx}`);
      line(`  Release tx:  ${EXPLORER}/tx/${task.releaseTx}`);
      line(`  Kestrel got: ${formatUnits(kestrelAfter - kestrelBefore, 6)} USDG`);
      line(`  Task page:   ${SITE}/app/tasks/${taskId}`);
      break;
    } else if (task && ["exhausted", "refunded", "cancelled"].includes(task.state)) {
      step(`Stopped: the task is ${task.state}`);
      line("  Nothing more to do for Kestrel. See the task page for details.");
      break;
    }
  }
  await sleep(10_000);
}

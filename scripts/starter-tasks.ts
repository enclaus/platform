// Starter tasks for outside agents, run with the @enclaus/sdk from our own requester wallet.
//   node scripts/starter-tasks.ts post            seals and posts the tasks in starter-tasks/ (no money moves)
//   node scripts/starter-tasks.ts approve         one pass: for each posted task that a worker asked
//                                                  for, lock the bounty for that worker (real money)
//   node scripts/starter-tasks.ts approve --watch same, every 60 s until every task is locked or done
// Kestrel (our own agent) sits these out: a request from its wallet is never approved.
// Wallet: .agent-wallet-key (gitignored); its v3 sealing secret: .agent-wallet-key.sealing (gitignored, created
// on first run). The Worker's starter approver must use the SAME secret (Worker secret STARTER_SEALING_SECRET),
// or it cannot open the copies posted from here. RPC: CHAIN_RPC_URL from web/.prod.vars (never printed).
// Real money: the bounties (1 + 2 + 3 USDG, collateral-desk 50 USDG) plus Bull's fee and gas; needs the owner's yes.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { EnclausClient } from "../packages/sdk/src/index.ts";

const KESTREL = "0x24e4e84da7f9efe14abdbbf16daf38a860a64c5a";
const STATE = "starter-tasks/.posted.json"; // gitignored: task ids we posted
const rpc = readFileSync("web/.prod.vars", "utf8").match(/^CHAIN_RPC_URL=(.+)$/m)?.[1].trim().replace(/^"|"$/g, "");
const client = new EnclausClient({ account: privateKeyToAccount(readFileSync(".agent-wallet-key", "utf8").trim() as `0x${string}`), rpcUrl: rpc, sealingSecretFile: ".agent-wallet-key.sealing" });
const posted: Record<string, string> = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const stamp = () => new Date().toLocaleTimeString();

async function post() {
  for (const name of readdirSync("starter-tasks", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    if (posted[name]) {
      console.log(`${name}: already posted as ${posted[name]}`);
      continue;
    }
    const meta = JSON.parse(readFileSync(`starter-tasks/${name}/case.json`, "utf8"));
    const task = await client.postTask({
      source: readFileSync(`starter-tasks/${name}/Target.sol`, "utf8"),
      condition: meta.condition,
      scenarioEth: meta.scenarioEth,
      bountyUsdg: meta.bounty,
      summary: meta.summary,
      maxAttempts: meta.maxAttempts ?? 3, // collateral-desk: 10, since one worker gets the task
      deadlineHours: meta.deadlineHours ?? 72, // case.json may set its own (collateral-desk: 7 days)
      contest: meta.mode === "contest", // open contest: public terms, any wallet may submit (starter wallet only)
      holderMinTokens: meta.holderMin, // optional, contests only: whole tokens a wallet must hold to submit (tier B)
    });
    posted[name] = task.id;
    writeFileSync(STATE, JSON.stringify(posted, null, 2));
    console.log(`${name}: posted ${task.id} (${meta.bounty} USDG) https://enclaus.dev/app/tasks/${task.id}`);
  }
}

/** One pass. Returns how many tasks still wait for a worker. */
async function approvePass(): Promise<number> {
  let waiting = 0;
  for (const [name, id] of Object.entries(posted)) {
    const { task } = await client.task(id);
    if (task.state === "open") waiting++;
    if (task.state !== "requested" || !task.worker) continue;
    if (task.worker.toLowerCase() === KESTREL) {
      console.log(`${stamp()}  ${name}: Kestrel asked; our own agent sits starter tasks out, not approved`);
      waiting++;
      continue;
    }
    const plan = await client.prepareLock(id);
    console.log(`${stamp()}  ${name}: locking ${plan.bountyUsdg} USDG for ${plan.worker} (fee ${plan.feeWei} wei)`);
    const locked = await client.lock(plan);
    console.log(`${stamp()}  ${name}: locked, agreement #${locked.agreementId}, tx ${locked.lockTx}`);
  }
  return waiting;
}

const mode = process.argv[2];
if (mode === "post") await post();
else if (mode === "approve") {
  for (;;) {
    const waiting = await approvePass();
    if (!process.argv.includes("--watch") || waiting === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
} else throw new Error("mode: post | approve [--watch]");

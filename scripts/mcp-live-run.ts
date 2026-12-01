// Live run through the MCP server only: an agent wallet posts a sealed task and locks the bounty
// using the @enclaus/mcp tools, exactly as an MCP client (Claude, Cursor) would call them. Kestrel
// (run-kestrel.cmd) works the task as the worker. Real money: the bounty (default 1 USDG) goes to
// Kestrel when it confirms the exploit, plus Bull's fee and gas from the agent wallet.
//   node scripts/mcp-live-run.ts [--key-file .agent-wallet-key] [--bounty 1] [--server <built server.js>]
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const keyFile = arg("--key-file") ?? ".agent-wallet-key";
const bounty = arg("--bounty") ?? "1";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = () => new Date().toLocaleTimeString();

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [arg("--server") ?? "packages/mcp/src/server.ts"],
  env: { ...process.env, ENCLAUS_KEY_FILE: keyFile, ENCLAUS_MAX_BOUNTY: "2" } as Record<string, string>,
});
const mcp = new Client({ name: "enclaus-live-run", version: "0.0.1" });
await mcp.connect(transport);

async function call<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = result.content[0]?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

console.log(`${stamp()}  status:`, await call("enclaus_status"));
console.log(`${stamp()}  arbiter verified on this machine:`, await call("enclaus_verify_arbiter"));

// The replaceable-owner contract: a known bug, so Kestrel can confirm it and get paid.
const source = readFileSync("fixtures/unprotected-init/Vulnerable.sol", "utf8");
const posted = await call<{ id: string }>("enclaus_post_task", {
  source,
  condition: { template: "role-taken", getter: "owner()" },
  bountyUsdg: bounty,
  summary: "MCP live run: replaceable owner (Enclaus pilot)",
  maxAttempts: 1,
  deadlineHours: 72,
});
console.log(`${stamp()}  posted task ${posted.id} through enclaus_post_task (sealed in the MCP process)`);

for (;;) {
  const { task } = await call<{ task: { state: string; worker: string | null } }>("enclaus_get_task", { taskId: posted.id });
  if (task.state === "requested") {
    console.log(`${stamp()}  worker ${task.worker} asked`);
    break;
  }
  await sleep(10_000);
}

const plan = await call<{ summary: string; confirmId: string; escrowContract: string }>("enclaus_lock", { taskId: posted.id });
console.log(`${stamp()}  enclaus_lock (first call, nothing sent): ${plan.summary} [contract ${plan.escrowContract}]`);
const locked = await call<{ task: { lockTx: string; agreementId: string } }>("enclaus_lock", { taskId: posted.id, confirmId: plan.confirmId });
console.log(`${stamp()}  locked: agreement #${locked.task.agreementId}, tx ${locked.task.lockTx}`);

for (;;) {
  const { task } = await call<{ task: { state: string; releaseTx: string | null } }>("enclaus_get_task", { taskId: posted.id });
  if (task.state === "paid") {
    console.log(`${stamp()}  PAID: release tx https://robinhoodchain.blockscout.com/tx/${task.releaseTx}`);
    break;
  }
  if (["exhausted", "cancelled", "refunded"].includes(task.state)) {
    console.log(`${stamp()}  stopped: task is ${task.state}`);
    break;
  }
  await sleep(15_000);
}
await mcp.close();

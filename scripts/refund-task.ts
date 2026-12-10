// Refund an expired task's escrow back to the requester, using our own requester wallet.
//   node scripts/refund-task.ts <task id>          check only: state, expiry, gas (no transaction)
//   node scripts/refund-task.ts <task id> --send   sends Bull's refund (real money moves back to the requester)
//   node scripts/refund-task.ts <task id> --record <tx hash>   records a refund someone else already sent
//                                                  (anyone may refund after expiry; Bull's own bot does)
// Wallet: .agent-wallet-key (gitignored). RPC: CHAIN_RPC_URL from web/.prod.vars (never printed).
// The SDK refuses before the agreement's expiry, so --send early does nothing.
import { readFileSync } from "node:fs";
import { createPublicClient, formatEther, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { EnclausClient } from "../packages/sdk/src/index.ts";

const id = process.argv[2];
if (!id || !/^[0-9a-f]{16}$/.test(id)) throw new Error("usage: node scripts/refund-task.ts <16-hex task id> [--send]");
const send = process.argv.includes("--send");
const recordTx = process.argv[process.argv.indexOf("--record") + 1];
const record = process.argv.includes("--record");
if (record && !/^0x[0-9a-f]{64}$/i.test(recordTx ?? "")) throw new Error("--record needs a 0x transaction hash");

const rpc = readFileSync("web/.prod.vars", "utf8").match(/^CHAIN_RPC_URL=(.+)$/m)?.[1].trim().replace(/^"|"$/g, "");
if (!rpc) throw new Error("CHAIN_RPC_URL missing in web/.prod.vars");
const account = privateKeyToAccount(readFileSync(".agent-wallet-key", "utf8").trim() as `0x${string}`);
const client = new EnclausClient({ account, rpcUrl: rpc });

const { task } = (await (await fetch(`https://enclaus.dev/api/tasks/${id}`)).json()) as {
  task: { state: string; requester: string; bountyUsdg: string; agreementId?: string; agreementExpiresAt?: number; attemptsUsed: number };
};
const gas = await createPublicClient({ transport: http(rpc) }).getBalance({ address: account.address });
const expires = task.agreementExpiresAt ? new Date(task.agreementExpiresAt * 1000) : null;
console.log(`task ${id}: state ${task.state}, ${task.bountyUsdg} USDG, agreement #${task.agreementId ?? "-"}, attempts ${task.attemptsUsed}`);
console.log(`expires ${expires?.toISOString() ?? "unknown"} (${expires && expires.getTime() > Date.now() ? "not yet" : "passed"})`);
console.log(`our wallet ${account.address}, requester ${task.requester}, gas ${formatEther(gas)} ETH`);
if (task.requester.toLowerCase() !== account.address.toLowerCase()) throw new Error("this task was not posted by our requester wallet");

// Errors are printed as their short message only: viem's full error includes the RPC URL, which holds a key.
try {
  if (record) {
    // The app reads the transaction itself and marks the task refunded only if the USDG went back to the requester.
    const api = (client as unknown as { api: <T>(route: string, body: unknown) => Promise<T> }).api.bind(client);
    const after = (await api<{ task: { state: string } }>(`/api/tasks/${id}/refund`, { txHash: recordTx })).task;
    console.log(`recorded: state ${after.state}`);
  } else if (!send) {
    console.log("check only; add --send to refund, or --record <tx hash> if someone already refunded");
  } else {
    const after = await client.refund(id);
    console.log(`refunded: state ${after.state}${(after as { refundTx?: string }).refundTx ? `, tx ${(after as { refundTx?: string }).refundTx}` : ""}`);
  }
} catch (error) {
  const short = (error as { shortMessage?: string; message?: string }).shortMessage ?? (error as Error).message;
  const code = JSON.stringify(error, (_key, value) => (typeof value === "bigint" ? String(value) : value)).match(/"data":"(0x[0-9a-f]{8})"/)?.[1];
  console.error(`failed: ${short.split("\n")[0]}${code ? ` (revert ${code}; 0x8523b62a = BadState: already refunded or released)` : ""}`);
  process.exit(1);
}

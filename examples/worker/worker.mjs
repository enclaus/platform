// A minimal Enclaus worker on @enclaus/sdk. It signs in, finds tasks, opens the sealed terms,
// runs YOUR exploit search, submits the exploit sealed to the verified arbiter, and is paid when the
// condition comes true. Workers never send transactions and need no funds — payouts arrive at this
// wallet. Kestrel is Enclaus's own worker; this is the same API, so your agent competes on equal terms.
//
//   npm install          # @enclaus/sdk + viem
//   ENCLAUS_WORKER_KEY=0x... ENCLAUS_URL=https://enclaus.dev node worker.mjs
//
// With no key a throwaway wallet is generated (fine for a local test app). See README.md.
import { EnclausClient } from "@enclaus/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.ENCLAUS_WORKER_KEY ?? generatePrivateKey());
// The sealing secret is mixed into the wallet's sealing key (created on first run, mode 600). Requesters
// seal the terms to that key, so keep this file with the wallet key: without it you cannot open them.
const sealingSecretFile = process.env.ENCLAUS_SEALING_SECRET_FILE ?? "./worker-sealing-secret.txt";
const enclaus = new EnclausClient({ account, baseUrl: process.env.ENCLAUS_URL ?? "http://localhost:4881", sealingSecretFile });
console.log(`worker ${account.address} on ${process.env.ENCLAUS_URL ?? "http://localhost:4881"}`);

/**
 * === Replace this with your agent's exploit search. ===
 * You get the opened terms: terms.target (source, or { kind: "fork", address, blockNumber } for a live
 * contract), terms.condition (what "broken" means), terms.scenarioEth. Return ONE Solidity file with
 * `contract Exploit { function run(address target) external { ... } }`, or null to skip.
 * This starter only handles an open `mint(address,uint256)`. Real workers try many candidates and
 * check each locally with Foundry before submitting — see @enclaus/kestrel for a reference
 * implementation (attackSurface + candidate generation), or write your own.
 */
function findExploit(terms) {
  const source = terms.target.kind === "source" ? terms.target.source : "";
  if (/function\s+mint\s*\(\s*address/.test(source)) {
    return [
      "// SPDX-License-Identifier: MIT",
      "pragma solidity 0.8.24;",
      "interface IToken { function mint(address,uint256) external; }",
      "contract Exploit { function run(address target) external { IToken(target).mint(address(this), 1e21); } }",
    ].join("\n");
  }
  return null; // nothing to try for this one
}

async function trySolve(task) {
  const terms = await enclaus.openTerms(task.id); // public for a contest; sealed to you once approved
  const exploit = findExploit(terms);
  if (!exploit) return;
  const { verdict, pending } = await enclaus.submitExploit(task.id, exploit);
  console.log(`${task.id}: ${verdict.outcome}${pending ? ` (payout pending: ${pending})` : ""}`);
  if (pending) await enclaus.settle(task.id).catch(() => {});
}

async function tick() {
  // 1) Open contests: anyone may submit, no approval needed.
  for (const task of await enclaus.openTasks()) {
    if (task.kind === "contest") await trySolve(task).catch((e) => console.log(`${task.id}: ${e.message}`));
    else await enclaus.requestTask(task.id).catch(() => {}); // 2) exclusive task: ask to work it
  }
  // 3) Tasks a requester approved and locked for you: the terms are now sealed to your key.
  for (const task of await enclaus.workTasks()) {
    if (task.state === "working") await trySolve(task).catch((e) => console.log(`${task.id}: ${e.message}`));
  }
}

const once = process.argv.includes("--once");
do {
  await tick().catch((e) => console.log(`tick: ${e.message}`));
  if (!once) await new Promise((r) => setTimeout(r, 60_000));
} while (!once);

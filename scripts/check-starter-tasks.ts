// Proves each starter task is solvable: runs our private reference exploit through the arbiter's own
// runner (twice, fresh chains) and expects "condition true". Then runs Kestrel's search to show
// whether our own agent would find it (it sits these tasks out either way). $0, local forge/anvil.
//   node scripts/check-starter-tasks.ts
import { readFileSync, readdirSync } from "node:fs";
import { checkTask } from "@enclaus/runner";
import { searchExploit } from "@enclaus/kestrel";

for (const name of readdirSync("starter-tasks", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
  const dir = `starter-tasks/${name}`;
  const source = readFileSync(`${dir}/Target.sol`, "utf8");
  const meta = JSON.parse(readFileSync(`${dir}/case.json`, "utf8"));
  const verdict = await checkTask({ target: { kind: "source", source, scenarioEth: meta.scenarioEth }, condition: meta.condition, exploitSource: readFileSync(`${dir}/Exploit.sol`, "utf8") });
  const kestrel = await searchExploit({ source, scenarioEth: meta.scenarioEth, condition: meta.condition, maxCandidates: 40 });
  console.log(`${name.padEnd(16)} reference exploit: ${verdict.outcome.padEnd(16)} (${verdict.message.slice(0, 60)}) | Kestrel: ${kestrel.found ? `found (${kestrel.profile})` : `not found in ${kestrel.tried}`}`);
}

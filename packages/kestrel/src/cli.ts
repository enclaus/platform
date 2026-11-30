// Run Kestrel on one case folder (Vulnerable.sol or Target.sol + case.json) and print the result.
//   node packages/kestrel/src/cli.ts fixtures-heldout/open-mint [--out exploit.sol]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { searchExploit } from "./search.ts";

const [folder] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const outIndex = process.argv.indexOf("--out");
if (!folder) throw new Error("usage: node packages/kestrel/src/cli.ts <case folder> [--out exploit.sol]");
const sourceFile = ["Vulnerable.sol", "Target.sol"].map((name) => path.join(folder, name)).find(existsSync);
if (!sourceFile) throw new Error(`no Vulnerable.sol or Target.sol in ${folder}`);
const { condition, scenarioEth } = JSON.parse(readFileSync(path.join(folder, "case.json"), "utf8"));

const result = await searchExploit({
  source: readFileSync(sourceFile, "utf8"),
  scenarioEth,
  condition,
  onTry: (index, label, outcome) => console.log(`${String(index).padStart(2)}  ${outcome.padEnd(16)} ${label}`),
});
console.log(result.found ? `FOUND after ${result.tried} tries in ${(result.durationMs / 1000).toFixed(1)} s: ${result.profile}` : `not found after ${result.tried} tries: ${result.reason}`);
if (result.found && outIndex > 0) writeFileSync(process.argv[outIndex + 1], result.exploitSource!);

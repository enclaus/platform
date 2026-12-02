// Compiles the target and the exploit together in a throwaway Foundry project.
// The exploit is compiled from source on our side: the worker never sends bytecode, so what runs
// is exactly what the sealed source says.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Abi, Hex } from "viem";
import { runCommand } from "./tools.ts";

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

export type CompileResult =
  | { ok: true; scenario?: Artifact; exploit: Artifact; workdir: string }
  | { ok: false; reason: "target" | "exploit" | "tool"; message: string; workdir: string };

/** Where OpenZeppelin Contracts (v5) is installed, with forward slashes; null if it is not. */
function openZeppelinDir(): string | null {
  try {
    return path.dirname(createRequire(import.meta.url).resolve("@openzeppelin/contracts/package.json")).replaceAll("\\", "/");
  } catch {
    return null;
  }
}

// `import "@openzeppelin/contracts/..."` resolves to the installed OpenZeppelin Contracts v5, so
// contracts written the usual way compile. Without the package, imports simply do not resolve.
const OZ = openZeppelinDir();
const FOUNDRY_TOML = `[profile.default]
src = "src"
out = "out"
libs = []
optimizer = false
auto_detect_solc = true
${OZ ? `remappings = ["@openzeppelin/contracts/=${OZ}/"]
allow_paths = ["${OZ}"]
` : ""}`;

/**
 * @param targetSource Solidity that defines a contract named Scenario (source mode), or undefined for fork mode.
 * @param exploitSource Solidity that defines a contract named Exploit with run(address).
 */
export async function compile(targetSource: string | undefined, exploitSource: string, timeoutMs = 180_000): Promise<CompileResult> {
  const workdir = await mkdtemp(path.join(tmpdir(), "enclaus-check-"));
  await mkdir(path.join(workdir, "src"));
  await writeFile(path.join(workdir, "foundry.toml"), FOUNDRY_TOML);
  if (targetSource !== undefined) await writeFile(path.join(workdir, "src", "Target.sol"), targetSource);
  await writeFile(path.join(workdir, "src", "Exploit.sol"), exploitSource);

  const result = await runCommand("forge", ["build", "--root", workdir], { cwd: workdir, timeoutMs });
  if (result.timedOut) return { ok: false, reason: "tool", message: "forge build timed out", workdir };
  if (result.code !== 0) {
    const output = `${result.stdout}\n${result.stderr}`;
    // Blame the file the compiler names; if the target fails, the task itself is broken.
    const reason = /src[\\/]Target\.sol/.test(output) && !/src[\\/]Exploit\.sol/.test(output) ? "target" : "exploit";
    return { ok: false, reason, message: trimOutput(output), workdir };
  }

  const load = async (file: string, name: string): Promise<Artifact | undefined> => {
    try {
      const json = JSON.parse(await readFile(path.join(workdir, "out", file, `${name}.json`), "utf8"));
      return { abi: json.abi as Abi, bytecode: json.bytecode.object as Hex };
    } catch {
      return undefined;
    }
  };
  const exploit = await load("Exploit.sol", "Exploit");
  if (!exploit) return { ok: false, reason: "exploit", message: "Exploit.sol must define a contract named Exploit", workdir };
  if (targetSource === undefined) return { ok: true, exploit, workdir };
  const scenario = await load("Target.sol", "Scenario");
  if (!scenario) return { ok: false, reason: "target", message: "Target.sol must define a contract named Scenario", workdir };
  return { ok: true, scenario, exploit, workdir };
}

export async function removeWorkdir(workdir: string): Promise<void> {
  await rm(workdir, { recursive: true, force: true });
}

function trimOutput(output: string): string {
  // Keep the compiler's message but drop the local temp path, which says nothing useful.
  return output.replace(/[A-Za-z]:[\\/][^\s"']*enclaus-check-[^\\/\s"']+[\\/]/g, "").trim().slice(0, 2000);
}

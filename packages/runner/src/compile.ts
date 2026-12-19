// Compiles the target and the exploit together in a throwaway Foundry project.
// The exploit is compiled from source on our side: the worker never sends bytecode, so what runs
// is exactly what the sealed source says.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Abi, Hex } from "viem";
import { runCommand } from "./tools.ts";
import { type CheckedTree, SourcePathError, checkSingleSource, checkSourceTree } from "./source-paths.ts";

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
  // Imports must stay inside the project: an absolute or escaping import would compile a file from
  // elsewhere on the machine (source-paths.ts).
  try {
    if (targetSource !== undefined) checkSingleSource(targetSource, "Target.sol");
  } catch (error) {
    if (error instanceof SourcePathError) return { ok: false, reason: "target", message: error.message, workdir };
    throw error;
  }
  try {
    checkSingleSource(exploitSource, "Exploit.sol");
  } catch (error) {
    if (error instanceof SourcePathError) return { ok: false, reason: "exploit", message: error.message, workdir };
    throw error;
  }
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

export type FlattenResult =
  | { ok: true; source: string; workdir: string }
  | { ok: false; message: string; workdir: string };

/**
 * Flattens a verified multi-file contract into one self-contained Solidity source, so the single-file
 * scan pipeline can take it. Writes every file at its own path, resolves @openzeppelin like compile(),
 * and runs `forge flatten` on the main file. Imports it cannot resolve (other libraries) fail here with
 * the compiler's own message, reported upstream as "could not be scanned". Caller removes the workdir.
 */
export async function flattenSources(files: Record<string, string>, mainPath: string, remappings: string[] = [], timeoutMs = 120_000): Promise<FlattenResult> {
  const workdir = await mkdtemp(path.join(tmpdir(), "enclaus-flatten-"));
  // The tree comes from a public verification record, so its paths, remappings and imports are
  // attacker-controlled: checked before anything is written (source-paths.ts).
  let tree: CheckedTree;
  try {
    tree = checkSourceTree(files, mainPath, remappings);
  } catch (error) {
    if (error instanceof SourcePathError) return { ok: false, message: `refused: ${error.message}`, workdir };
    throw error;
  }
  // Files are written at their own verified paths, with the project root nested `tree.root` deep in
  // the workdir so trees that name files above their root (../../lib/...) still land inside it. The
  // project's own remappings (from the verification, e.g. @uniswap/v4-core/=...) are applied, so imports
  // resolve the same way they did when the contract was verified. Flatten does not compile, so
  // optimizer/viaIR/evm settings do not matter here; a contract that then needs them is reported upstream.
  const root = path.join(workdir, tree.root);
  await mkdir(root, { recursive: true });
  const toml = `[profile.default]\nsrc = "."\nout = "out"\nlibs = []\noptimizer = false\nauto_detect_solc = true\nauto_detect_remappings = false\nallow_paths = [${JSON.stringify(workdir)}]\n${tree.remappings.length ? `remappings = [${tree.remappings.map((r) => JSON.stringify(r)).join(", ")}]\n` : ""}`;
  await writeFile(path.join(root, "foundry.toml"), toml);
  for (const [rel, content] of Object.entries(tree.files)) {
    const full = path.join(workdir, rel);
    // Second line of defense after checkSourceTree: the resolved path must be inside the workdir.
    if (!full.startsWith(workdir + path.sep)) return { ok: false, message: `refused: file path ${rel} points outside the project`, workdir };
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  const result = await runCommand("forge", ["flatten", path.join(workdir, tree.mainPath), "--root", root], { cwd: root, timeoutMs });
  if (result.timedOut) return { ok: false, message: "forge flatten timed out", workdir };
  if (result.code !== 0 || result.stdout.trim().length === 0) return { ok: false, message: trimOutput(`${result.stdout}\n${result.stderr}`) || "forge flatten produced no output", workdir };
  return { ok: true, source: result.stdout, workdir };
}

function trimOutput(output: string): string {
  // Keep the compiler's message but drop the local temp path, which says nothing useful.
  return output.replace(/[A-Za-z]:[\\/][^\s"']*enclaus-(check|flatten)-[^\\/\s"']+[\\/]/g, "").trim().slice(0, 2000);
}

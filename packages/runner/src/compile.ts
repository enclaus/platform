// Compiles the target and the exploit together in a throwaway Foundry project.
// The exploit is compiled from source on our side: the worker never sends bytecode, so what runs
// is exactly what the sealed source says.

import { createHash } from "node:crypto";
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

export interface CompileOptions {
  /**
   * When the plain build fails with "Stack too deep", build again the way large live contracts are
   * deployed: first with the optimizer on (some fit only then), then with the IR pipeline and the
   * optimizer (solc's own advice). The step that worked is remembered per target source, so the next
   * candidates of the same scan build that way at once. Off by default: the arbiter's checks keep the
   * plain build only, until an arbiter release says otherwise. Kestrel's scans turn it on.
   */
  viaIrRetry?: boolean;
}

/** solc's "Stack too deep" error, from either code generator ("... too deep in the stack" from Yul). */
export const STACK_TOO_DEEP = /Stack too deep|too deep in the stack/i;

/** The builds tried in order when the plain one runs out of stack. */
const BUILD_STEPS: string[][] = [[], ["--optimize", "--optimizer-runs", "200"], ["--via-ir", "--optimize", "--optimizer-runs", "200"]];
/** Target source hash -> the BUILD_STEPS index that built it. Small and bounded: one scan uses one target. */
const buildStepFor = new Map<string, number>();
const MAX_REMEMBERED = 64;

/**
 * @param targetSource Solidity that defines a contract named Scenario (source mode), or undefined for fork mode.
 * @param exploitSource Solidity that defines a contract named Exploit with run(address).
 */
export async function compile(targetSource: string | undefined, exploitSource: string, timeoutMs = 180_000, options: CompileOptions = {}): Promise<CompileResult> {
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

  const started = Date.now();
  const targetKey = options.viaIrRetry && targetSource !== undefined ? createHash("sha256").update(targetSource).digest("hex") : null;
  let step = (targetKey && buildStepFor.get(targetKey)) || 0;
  let result = await runCommand("forge", ["build", "--root", workdir, ...BUILD_STEPS[step], ...(step ? ["--force"] : [])], { cwd: workdir, timeoutMs });
  if (result.timedOut) return { ok: false, reason: "tool", message: "forge build timed out", workdir };
  while (targetKey && result.code !== 0 && step < BUILD_STEPS.length - 1 && STACK_TOO_DEEP.test(`${result.stdout}\n${result.stderr}`)) {
    // Same project, the time that is left; --force so nothing from the failed build is reused.
    step++;
    const left = Math.max(1_000, timeoutMs - (Date.now() - started));
    result = await runCommand("forge", ["build", "--root", workdir, ...BUILD_STEPS[step], "--force"], { cwd: workdir, timeoutMs: left });
    if (result.timedOut) return { ok: false, reason: "tool", message: `forge build ${BUILD_STEPS[step].join(" ")} timed out`, workdir };
  }
  if (targetKey && result.code === 0 && step > 0) {
    if (buildStepFor.size >= MAX_REMEMBERED) buildStepFor.delete(buildStepFor.keys().next().value!);
    buildStepFor.set(targetKey, step);
  }
  if (result.code !== 0) {
    const output = `${result.stdout}\n${result.stderr}`;
    // Blame the file the compiler names; if the target fails, the task itself is broken.
    // Scans only: "Stack too deep" from the assembler often names no file, and a scan's exploit is ours
    // and small, so it is the target's size. Never on the arbiter path, where a worker's exploit could
    // otherwise get its own failure blamed on the task.
    const blamesTarget = /src[\\/]Target\.sol/.test(output) || (options.viaIrRetry === true && targetSource !== undefined && STACK_TOO_DEEP.test(output));
    const reason = blamesTarget && !/src[\\/]Exploit\.sol/.test(output) ? "target" : "exploit";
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

/**
 * Builds many standalone exploits (no imports of a target) in one forge run: src/E0.sol, src/E1.sol, ...
 * Each must define a contract named Exploit. Returns the artifacts in input order, or null when the batch
 * does not build (the caller then builds each one on its own and gets each one's own error).
 */
export async function compileExploits(sources: string[], timeoutMs = 120_000): Promise<Artifact[] | null> {
  const workdir = await mkdtemp(path.join(tmpdir(), "enclaus-check-"));
  try {
    sources.forEach((source, i) => checkSingleSource(source, `E${i}.sol`));
    await mkdir(path.join(workdir, "src"));
    await writeFile(path.join(workdir, "foundry.toml"), FOUNDRY_TOML);
    await Promise.all(sources.map((source, i) => writeFile(path.join(workdir, "src", `E${i}.sol`), source)));
    const result = await runCommand("forge", ["build", "--root", workdir], { cwd: workdir, timeoutMs });
    if (result.timedOut || result.code !== 0) return null;
    const artifacts: Artifact[] = [];
    for (let i = 0; i < sources.length; i++) {
      const json = JSON.parse(await readFile(path.join(workdir, "out", `E${i}.sol`, "Exploit.json"), "utf8"));
      artifacts.push({ abi: json.abi as Abi, bytecode: json.bytecode.object as Hex });
    }
    return artifacts;
  } catch {
    return null;
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

export async function removeWorkdir(workdir: string): Promise<void> {
  if (!workdir) return;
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
  return { ok: true, source: basesFirst(result.stdout), workdir };
}

/** The source with comments and string literals blanked out (same length), so braces and keywords
 *  inside them are not read as code. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Puts every contract, interface and library after the ones it inherits from. `forge flatten` orders
 * files by their imports, and a tree with circular imports can come out with a base below the contract
 * that uses it ("Definition of base has to precede definition of derived contract": Uniswap v4's
 * PositionManager, ZkLighter). Only those definitions move, each with the comments just above it, into
 * the slots definitions held before; a source already in order comes back unchanged. Exported for tests.
 */
export function basesFirst(source: string): string {
  const code = codeOnly(source);
  // Brace depth at each top-level candidate: only depth-0 definitions move.
  const header = /\b(?:abstract\s+)?(?:contract|interface|library)\s+([A-Za-z_$][\w$]*)([^{;]*)\{/g;
  type Block = { name: string; bases: string[]; start: number; end: number };
  const blocks: Block[] = [];
  let depth = 0;
  let scanned = 0;
  for (let match = header.exec(code); match; match = header.exec(code)) {
    for (; scanned < match.index; scanned++) depth += code[scanned] === "{" ? 1 : code[scanned] === "}" ? -1 : 0;
    if (depth !== 0) continue;
    // The matching close brace of this definition.
    let i = match.index + match[0].length;
    for (let level = 1; i < code.length && level > 0; i++) level += code[i] === "{" ? 1 : code[i] === "}" ? -1 : 0;
    // Start: back over the whitespace and comments right above it (blank in `code`), to the line start.
    let start = match.index;
    while (start > 0 && /\s/.test(code[start - 1])) start--;
    while (start < match.index && code[start] !== "\n") start++;
    if (code[start] === "\n") start++;
    const inherits = match[2].match(/^\s*is\s+([\s\S]*)$/)?.[1] ?? "";
    // Drop constructor arguments (nested parentheses too), then take each base's last name part.
    let flat = inherits;
    for (let previous = ""; previous !== flat; ) [previous, flat] = [flat, flat.replace(/\([^()]*\)/g, "")];
    const bases = flat.split(",").map((b) => b.trim().split(".").pop()!.trim()).filter(Boolean);
    blocks.push({ name: match[1], bases, start: Math.max(start, blocks.length ? blocks[blocks.length - 1].end : 0), end: i });
    header.lastIndex = i;
    scanned = i;
  }
  const byName = new Map(blocks.map((b) => [b.name, b]));
  const ordered: Block[] = [];
  const seen = new Set<Block>();
  const visit = (block: Block) => {
    if (seen.has(block)) return;
    seen.add(block);
    for (const base of block.bases) {
      const found = byName.get(base);
      if (found) visit(found);
    }
    ordered.push(block);
  };
  blocks.forEach(visit);
  if (ordered.every((block, k) => block === blocks[k])) return source;
  let out = "";
  let cursor = 0;
  blocks.forEach((slot, k) => {
    out += source.slice(cursor, slot.start) + source.slice(ordered[k].start, ordered[k].end);
    cursor = slot.end;
  });
  return out + source.slice(cursor);
}

function trimOutput(output: string): string {
  // Keep the compiler's message but drop the local temp path, which says nothing useful.
  return output.replace(/[A-Za-z]:[\\/][^\s"']*enclaus-(check|flatten)-[^\\/\s"']+[\\/]/g, "").trim().slice(0, 2000);
}

// Path checks for Solidity sources that come from outside (verified file trees from Sourcify or
// Blockscout, pasted sources, workers' exploits). forge writes, reads and inlines whatever paths it is
// given: a file named "../x", an import of "/data/key" or "../../x", or a remapping "x/=/etc/" would
// let a crafted contract write outside the throwaway project, or have forge flatten copy any file on the
// machine into the source we compile (and so into error messages we return). Every path is therefore
// checked as text, before anything is written or any tool runs: it must stay inside the project root.
// Pure, no I/O.

import path from "node:path";

export class SourcePathError extends Error {}

const posix = path.posix;

/** The import paths a Solidity source names. Deliberately loose (it also matches imports inside
 *  comments and strings), so nothing forge would resolve slips past; a false match only refuses. */
export function importPathsOf(source: string): string[] {
  return [...source.matchAll(/\bimport\b[^;"']*?["']([^"']*)["']/g)].map((match) => match[1]);
}

/** A path as forward-slash text, refused if it is absolute, names a drive or holds a NUL. */
function plainPath(value: string, what: string): string {
  if (value.includes("\0")) throw new SourcePathError(`${what} contains a NUL character`);
  const text = value.replaceAll("\\", "/");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text) || text.startsWith("//")) throw new SourcePathError(`${what} is an absolute path: ${value}`);
  // A URL-like name (Remix: https://github.com/...) is just a relative path here: it normalizes to
  // "https:/github.com/..." inside the project, as solc treated it.
  return text;
}

/**
 * Paths are checked in "workdir space": relative to the folder we write into, where the project root
 * sits `base` deep ("" or "_up/_up/"). Verified monorepo trees often name files above their project
 * root (../../lib/openzeppelin-contracts/...); nesting the root keeps those inside the workdir.
 * Returns the normalized workdir-space path; throws if it would leave the workdir.
 */
export function insideProject(value: string, what: string, base = ""): string {
  const normalized = posix.normalize(base + plainPath(value, what));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) throw new SourcePathError(`${what} points outside the project: ${value}`);
  return normalized;
}

/** The deepest a tree may reach above its project root. */
export const MAX_LEVELS_UP = 8;

/** How many folders above the project root a relative path reaches (0 if it stays below the root). */
function levelsUp(value: string): number {
  let level = 0;
  let lowest = 0;
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment === "..") level--;
    else if (segment !== "." && segment !== "") level++;
    lowest = Math.min(lowest, level);
  }
  return -lowest;
}

interface Remapping {
  context: string;
  prefix: string;
  /** In workdir space. */
  target: string;
}

/**
 * Keeps the `[context:]prefix=target` remappings whose target stays inside the workdir and drops the
 * rest. Dropping (not refusing the tree) matters: many real verifications carry the deployer's own
 * absolute build paths (e.g. ds-test/=/home/dev/project/lib/...) that no import uses. An import that
 * did need a dropped remapping then resolves inside the project or not at all, never outside it.
 */
export function safeRemappings(remappings: string[], base = ""): { parsed: Remapping[]; kept: string[] } {
  const parsed: Remapping[] = [];
  const kept: string[] = [];
  for (const line of remappings) {
    try {
      parsed.push(parseRemapping(line, base));
      kept.push(line);
    } catch (error) {
      if (!(error instanceof SourcePathError)) throw error;
    }
  }
  return { parsed, kept };
}

/** Parses one `[context:]prefix=target` remapping; throws if it is malformed or its target leaves the workdir. */
export function parseRemapping(line: string, base = ""): Remapping {
  if (line.includes("\0")) throw new SourcePathError("a remapping contains a NUL character");
  const equals = line.indexOf("=");
  if (equals <= 0) throw new SourcePathError(`not a remapping: ${line}`);
  const left = line.slice(0, equals);
  const colon = left.indexOf(":");
  const context = colon >= 0 ? left.slice(0, colon) : "";
  const prefix = colon >= 0 ? left.slice(colon + 1) : left;
  const rawTarget = line.slice(equals + 1);
  // An empty target maps onto the project root itself.
  const target = rawTarget === "" ? base : insideProject(rawTarget, `remapping target in ${line}`, base) + (rawTarget.endsWith("/") ? "/" : "");
  return { context, prefix, target };
}

/** Where an import resolves, as forge would, in workdir space; throws if it would leave the workdir. */
export function resolveImport(fromFile: string, importPath: string, remappings: Remapping[] = [], base = ""): string {
  const what = `import "${importPath}" in ${fromFile}`;
  const text = plainPath(importPath, what);
  if (text.startsWith("./") || text.startsWith("../")) return insideProject(posix.join(posix.dirname(fromFile), text), what);
  // Longest matching remapping prefix wins, as in solc.
  const match = remappings.filter((r) => text.startsWith(r.prefix) && (r.context === "" || fromFile.startsWith(base + r.context))).sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match ? insideProject(match.target + text.slice(match.prefix.length), what) : insideProject(text, what, base);
}

export interface CheckedTree {
  /** File contents by workdir-space path. */
  files: Record<string, string>;
  /** The main file, workdir-space. */
  mainPath: string;
  /** The remappings kept, as given (forge reads them relative to the project root). */
  remappings: string[];
  /** Where the project root sits inside the workdir: "" or "_up/" repeated. */
  root: string;
}

/**
 * Checks a whole verified file tree before it is written: every file path and the main path stay
 * inside the workdir, remappings that would leave it are dropped, and every import of every file
 * resolves inside it.
 */
export function checkSourceTree(files: Record<string, string>, mainPath: string, remappings: string[] = []): CheckedTree {
  // Nest the root as deep as the tree reaches above it (absolute paths are refused below, not counted).
  const reach = [...Object.keys(files), mainPath, ...remappings.map((line) => line.slice(line.indexOf("=") + 1))].filter((p) => !/^([\\/]|[A-Za-z]:)/.test(p));
  const levels = Math.min(MAX_LEVELS_UP, Math.max(0, ...reach.map(levelsUp)));
  const base = "_up/".repeat(levels);
  const checked: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    const normalized = insideProject(rel, `file path ${rel}`, base);
    // Two spellings of one path (a/../b.sol and b.sol) are fine when they hold the same text, as solc
    // saw them; different texts at one place would make the flatten ambiguous.
    if (normalized in checked && checked[normalized] !== content) throw new SourcePathError(`two different files map to ${normalized}`);
    checked[normalized] = content;
  }
  const main = insideProject(mainPath, `main path ${mainPath}`, base);
  if (!(main in checked)) throw new SourcePathError(`main path ${mainPath} is not one of the files`);
  const { parsed, kept } = safeRemappings(remappings, base);
  for (const [file, content] of Object.entries(checked)) {
    for (const imported of importPathsOf(content)) resolveImport(file, imported, parsed, base);
  }
  return { files: checked, mainPath: main, remappings: kept, root: base };
}

/** For the single-file compiler: the target's and the exploit's imports stay inside the project
 *  (OpenZeppelin is mapped in by compile() itself and allowed by name). */
export function checkSingleSource(source: string, fileName: string): void {
  for (const imported of importPathsOf(source)) {
    if (imported.startsWith("@openzeppelin/contracts/") && !imported.includes("..")) continue;
    resolveImport(`src/${fileName}`, imported);
  }
}

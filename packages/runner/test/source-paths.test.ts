// Path checks for outside Solidity sources (source-paths.ts), and the end-to-end guarantee in
// flattenSources and compile(): nothing is written outside the workdir and no file outside it is read.
// The end-to-end cases need forge on PATH.
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LEVELS_UP, SourcePathError, checkSingleSource, checkSourceTree, compile, flattenSources, importPathsOf, removeWorkdir, resolveImport } from "../src/index.ts";
import { toolEnv } from "../src/tools.ts";

const ok = "pragma solidity ^0.8.20;\ncontract A {}\n";

describe("checkSourceTree", () => {
  it("accepts a normal tree and normalizes its paths", () => {
    const tree = checkSourceTree(
      { "src/Vault.sol": 'import "./lib/Math.sol";\nimport {X} from "@oz/token/X.sol";\n', "src/lib/Math.sol": ok, "lib/oz/token/X.sol": ok, "src\\Win.sol": ok },
      "./src/Vault.sol",
      ["@oz/=lib/oz/"],
    );
    expect(Object.keys(tree.files).sort()).toEqual(["lib/oz/token/X.sol", "src/Vault.sol", "src/Win.sol", "src/lib/Math.sol"]);
    expect(tree.mainPath).toBe("src/Vault.sol");
  });

  it("nests the project root for monorepo trees, so files above it stay inside the workdir", () => {
    const tree = checkSourceTree({ "src/Main.sol": 'import "../../lib/oz/Ownable.sol";\n', "../../lib/oz/Ownable.sol": ok }, "src/Main.sol", ["@oz/=../../lib/oz/"]);
    expect(tree.root).toBe("_up/_up/");
    expect(Object.keys(tree.files).sort()).toEqual(["_up/_up/src/Main.sol", "lib/oz/Ownable.sol"]);
    expect(tree.mainPath).toBe("_up/_up/src/Main.sol");
    expect(tree.remappings).toEqual(["@oz/=../../lib/oz/"]);
  });

  it("refuses a tree that reaches more than MAX_LEVELS_UP above its root", () => {
    expect(() => checkSourceTree({ "Main.sol": ok, [`${"../".repeat(MAX_LEVELS_UP + 1)}x.sol`]: ok }, "Main.sol")).toThrow(SourcePathError);
  });

  it("an import cannot climb above the nested root plus its levels", () => {
    // A dummy ../ file raises the root one level; an import two levels up must still be refused.
    expect(() => checkSourceTree({ "Main.sol": 'import "../../secret.sol";\n', "../x.sol": ok }, "Main.sol")).toThrow(SourcePathError);
  });

  it.each([
    ["/etc/passwd"],
    ["\\\\server\\share\\x.sol"],
    ["C:/Windows/x.sol"],
    ["c:x.sol"],
    ["a\0b.sol"],
    ["."],
  ])("refuses the file path %j", (bad) => {
    expect(() => checkSourceTree({ "Main.sol": ok, [bad]: ok }, "Main.sol")).toThrow(SourcePathError);
  });

  it("accepts two spellings of one path with the same text, refuses different texts", () => {
    expect(() => checkSourceTree({ "Main.sol": ok, "lib/../B.sol": ok, "B.sol": ok }, "Main.sol")).not.toThrow();
    expect(() => checkSourceTree({ "Main.sol": ok, "lib/../B.sol": ok, "B.sol": "contract Other {}" }, "Main.sol")).toThrow(/two different files/);
  });

  it("treats a Remix-style URL source name as a relative path inside the project", () => {
    const tree = checkSourceTree({ "Main.sol": 'import "https://github.com/OpenZeppelin/oz/blob/v5/ERC20.sol";\n', "https://github.com/OpenZeppelin/oz/blob/v5/ERC20.sol": ok }, "Main.sol");
    expect(Object.keys(tree.files)).toContain("https:/github.com/OpenZeppelin/oz/blob/v5/ERC20.sol");
  });

  it("refuses a main path outside the tree or outside the project", () => {
    expect(() => checkSourceTree({ "Main.sol": ok }, "../Main.sol")).toThrow(SourcePathError);
    expect(() => checkSourceTree({ "Main.sol": ok }, "Other.sol")).toThrow("not one of the files");
  });

  it("keeps a remapping that points above the root (the root is nested for it)", () => {
    const tree = checkSourceTree({ "Main.sol": ok }, "Main.sol", ["x/=../shared/"]);
    expect(tree.remappings).toEqual(["x/=../shared/"]);
    expect(tree.root).toBe("_up/");
  });

  it.each([["x/=/etc/"], ["x/=C:/Users/"], [`x/=${"../".repeat(9)}up/`], ["noequals"], ["x/=a\0b/"], ["ds-test/=/home/dev/project/lib/forge-std/lib/ds-test/src/"]])("drops the remapping %j and keeps the tree", (bad) => {
    const tree = checkSourceTree({ "Main.sol": ok }, "Main.sol", ["@oz/=lib/oz/", bad]);
    expect(tree.remappings).toEqual(["@oz/=lib/oz/"]);
  });

  it("an import that needed a dropped remapping resolves inside the project, never outside", () => {
    expect(resolveImport("Main.sol", "x/secret.key")).toBe("x/secret.key");
    expect(() => checkSourceTree({ "Main.sol": 'import "x/secret.key";\n' }, "Main.sol", ["x/=/data/"])).not.toThrow();
  });

  it.each([
    ['import "../../outside/secret.sol";'],
    ['import "/data/relayer.key";'],
    ['import {A} from "C:/Users/me/A.sol";'],
    ['import * as B from "lib/../../up.sol";'],
    ['import"../x.sol";'],
    ['import\n  {A}\n  from\n  "../../x.sol";'],
    ['// import "../commented.sol";'],
  ])("refuses an import that leaves the project: %j", (line) => {
    expect(() => checkSourceTree({ "Main.sol": `${line}\n${ok}` }, "Main.sol")).toThrow(SourcePathError);
  });

  it("refuses an import that leaves the project through a remapping", () => {
    expect(() => checkSourceTree({ "Main.sol": 'import "x/../../../up.sol";\n' }, "Main.sol", ["x/=lib/"])).toThrow(SourcePathError);
  });
});

describe("resolveImport and importPathsOf", () => {
  it("resolves like forge: relative to the file, remapped by the longest prefix", () => {
    expect(resolveImport("src/a/A.sol", "../B.sol")).toBe("src/B.sol");
    expect(resolveImport("src/A.sol", "@x/y/Z.sol", [{ context: "", prefix: "@x/", target: "lib/x/" }, { context: "", prefix: "@x/y/", target: "lib/y/" }])).toBe("lib/y/Z.sol");
    expect(resolveImport("src/A.sol", "plain/Path.sol")).toBe("plain/Path.sol");
  });

  it("finds every import form", () => {
    expect(importPathsOf('import "a.sol";\nimport {B} from "./b.sol";\nimport * as C from \'../c.sol\';\nimport"d.sol";')).toEqual(["a.sol", "./b.sol", "../c.sol", "d.sol"]);
  });

  it("checkSingleSource allows OpenZeppelin and sibling imports, refuses the rest", () => {
    expect(() => checkSingleSource('import "@openzeppelin/contracts/token/ERC20/ERC20.sol";\nimport "./Exploit.sol";\n', "Target.sol")).not.toThrow();
    expect(() => checkSingleSource('import "@openzeppelin/contracts/../../../x.sol";\n', "Target.sol")).toThrow(SourcePathError);
    expect(() => checkSingleSource('import "/home/node/secret.sol";\n', "Exploit.sol")).toThrow(SourcePathError);
    expect(() => checkSingleSource('import "../../x.sol";\n', "Exploit.sol")).toThrow(SourcePathError);
  });
});

// End to end with forge: the attacks that worked before this check (2026-12-18 triage).
describe("no read or write outside the workdir", () => {
  const TIMEOUT = 120_000;
  let outside: string;
  let rel: string;
  let abs: string;
  beforeAll(async () => {
    outside = await mkdtemp(path.join(tmpdir(), "enclaus-outside-"));
    await writeFile(path.join(outside, "secret.key"), "CANARY-SECRET-0001\n");
    await writeFile(path.join(outside, "secret.sol"), 'pragma solidity ^0.8.20;\ncontract Leak { string public s = "CANARY-SECRET-0002"; }\n');
    rel = path.relative(tmpdir(), outside).replaceAll("\\", "/");
    abs = outside.replaceAll("\\", "/");
  });
  afterAll(async () => {
    await rm(outside, { recursive: true, force: true });
  });

  const main = (imp: string) => `pragma solidity ^0.8.20;\nimport "${imp}";\ncontract Main {}\n`;

  it("flattenSources never writes a file outside the workdir", { timeout: TIMEOUT }, async () => {
    // One level up lands inside the workdir (nested root); deeper than MAX_LEVELS_UP is refused.
    const flat = await flattenSources({ "Main.sol": ok, [`../${rel}/written.sol`]: ok }, "Main.sol");
    expect(existsSync(path.join(outside, "written.sol"))).toBe(false);
    await removeWorkdir(flat.workdir);
    const deep = await flattenSources({ "Main.sol": ok, [`${"../".repeat(MAX_LEVELS_UP + 1)}written.sol`]: ok }, "Main.sol");
    expect(deep.ok).toBe(false);
    await removeWorkdir(deep.workdir);
  });

  it("flattenSources flattens a monorepo tree that names files above its root", { timeout: TIMEOUT }, async () => {
    const lib = "pragma solidity ^0.8.20;\ncontract Lib {}\n";
    const flat = await flattenSources({ "src/Main.sol": 'pragma solidity ^0.8.20;\nimport "../../../lib/Lib.sol";\nimport "@x/Lib.sol";\ncontract Main is Lib {}\n', "../../lib/Lib.sol": lib }, "src/Main.sol", ["@x/=../../lib/", "ds-test/=/home/dev/project/lib/ds-test/src/"]);
    expect(flat.ok, flat.ok ? "" : flat.message).toBe(true);
    if (flat.ok) expect(flat.source).toContain("contract Lib");
    await removeWorkdir(flat.workdir);
  });

  it.each([
    ["a relative import", () => [{ "Main.sol": main(`../${rel}/secret.key`) }, []]],
    ["an absolute import", () => [{ "Main.sol": main(`${abs}/secret.key`) }, []]],
    ["a remapping", () => [{ "Main.sol": main("x/secret.key") }, [`x/=${abs}/`]]],
  ] as const)("flattenSources refuses to read a file outside through %s", { timeout: TIMEOUT }, async (_label, make) => {
    const [files, remappings] = make() as [Record<string, string>, string[]];
    const flat = await flattenSources(files, "Main.sol", remappings);
    expect(flat.ok).toBe(false);
    expect(flat.ok ? flat.source : flat.message).not.toContain("CANARY");
    await removeWorkdir(flat.workdir);
  });

  it("compile refuses an absolute import in the target or the exploit", { timeout: TIMEOUT }, async () => {
    const exploit = "pragma solidity ^0.8.20;\ncontract Exploit { function run(address) external {} }\n";
    const target = await compile(`pragma solidity ^0.8.20;\nimport "${abs}/secret.sol";\ncontract Scenario {}\n`, exploit);
    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.reason).toBe("target");
    await removeWorkdir(target.workdir);
    const viaExploit = await compile("pragma solidity ^0.8.20;\ncontract Scenario {}\n", `pragma solidity ^0.8.20;\nimport "${abs}/secret.sol";\ncontract Exploit { function run(address) external {} }\n`);
    expect(viaExploit.ok).toBe(false);
    if (!viaExploit.ok) expect(viaExploit.reason).toBe("exploit");
    await removeWorkdir(viaExploit.workdir);
  });
});

describe("toolEnv", () => {
  it("passes only what Foundry needs, never the service's secrets", () => {
    const env = toolEnv({ PATH: "/usr/bin", HOME: "/home/node", FOUNDRY_PROFILE: "ci", SCAN_CHAIN_RPC_URL: "https://rpc/key", SCAN_BLOCKSCOUT_API_KEY: "k", ARBITER_TOKEN: "t" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/node", FOUNDRY_PROFILE: "ci" });
  });
});

// What a crafted source could have read through forge before 3224fb0: the child's own environment.
describe("forge's environment", () => {
  it.skipIf(process.platform !== "linux")("/proc/self/environ of a tool run has no SCAN_* values", async () => {
    const { runCommand } = await import("../src/tools.ts");
    process.env.SCAN_TEST_SECRET = "canary-scan-secret-0001";
    try {
      const result = await runCommand("cat", ["/proc/self/environ"], { cwd: tmpdir(), timeoutMs: 5000 });
      expect(result.code).toBe(0);
      const names = result.stdout.split("\0").map((entry) => entry.split("=")[0]);
      expect(names.filter((name) => name.startsWith("SCAN_"))).toEqual([]);
      expect(result.stdout).not.toContain("canary-scan-secret-0001");
    } finally {
      delete process.env.SCAN_TEST_SECRET;
    }
  });
});

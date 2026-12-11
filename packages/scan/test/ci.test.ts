// Pure parts of the Kestrel CI core: which files get scanned, and the Markdown summary. No chain.
import { describe, expect, it } from "vitest";
import { type CiResult, renderCiSummary, solFilesToScan } from "../src/ci.ts";

describe("solFilesToScan", () => {
  it("keeps contract .sol files and drops tests, mocks, scripts and dependencies", () => {
    const kept = solFilesToScan([
      "src/Vault.sol",
      "contracts/Token.sol",
      "test/Vault.t.sol",
      "src/Vault.t.sol",
      "script/Deploy.s.sol",
      "test/mocks/MockOracle.sol",
      "lib/openzeppelin/ERC20.sol",
      "node_modules/x/A.sol",
      "README.md",
      "src/Deploy.s.sol",
    ]);
    expect(kept).toEqual(["src/Vault.sol", "contracts/Token.sol"]);
  });
});

const r = (over: Partial<CiResult>): CiResult => ({ file: "src/A.sol", verdict: "none-found", tried: 12, reason: null, exploitSource: null, summary: "", ...over });

describe("renderCiSummary", () => {
  it("says so when no contracts changed", () => {
    expect(renderCiSummary([])).toContain("No Solidity contracts changed");
  });

  it("marks a clean run and carries the not-an-audit limit", () => {
    const md = renderCiSummary([r({}), r({ file: "src/B.sol", verdict: "could-not-check", tried: 0, reason: "does-not-compile" })]);
    expect(md).toContain("✅");
    expect(md).toContain("0 with a working exploit, 1 none found, 1 could not be checked");
    expect(md).toContain("could not check");
    expect(md).toMatch(/not an audit/i);
  });

  it("flags a finding and withholds the exploit source by default", () => {
    const md = renderCiSummary([r({ verdict: "exploit-found", tried: 3, exploitSource: "contract Exploit { function run(address t) external { /* drain */ } }" })]);
    expect(md).toContain("⚠️");
    expect(md).toContain("**exploit found**");
    expect(md).toContain("withheld from the log");
    expect(md).not.toContain("drain");
  });

  it("includes the exploit source only when showExploit is set", () => {
    const md = renderCiSummary([r({ verdict: "exploit-found", tried: 3, exploitSource: "contract Exploit { /* SECRET-PAYLOAD */ }" })], { showExploit: true });
    expect(md).toContain("SECRET-PAYLOAD");
    expect(md).toContain("```solidity");
  });
});

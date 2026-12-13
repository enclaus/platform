import { describe, expect, it } from "vitest";
import { parseTaskDraft } from "../lib/task-draft-import";

const ADDRESS = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";

// The JSON block the Enclaus Aeon pack's enclaus-prove prints (v0.2.0), as an operator would paste it.
const proveArgs = {
  deployedContract: { address: ADDRESS, blockNumber: "135531251" },
  condition: { template: "role-taken", getter: "owner()" },
  bountyUsdg: "2",
  summary: "Exploit check of a live Robinhood Chain contract on a pinned fork.",
  maxAttempts: 3,
  deadlineHours: 72,
};

describe("parseTaskDraft", () => {
  it("fills every field from the pack's JSON block", () => {
    const result = parseTaskDraft(JSON.stringify(proveArgs, null, 2));
    expect(result).toEqual({
      ok: true,
      skipped: [],
      draft: { address: ADDRESS, template: "role-taken", getter: "owner()", bounty: "2", maxAttempts: 3, deadlineHours: 72, summary: proveArgs.summary },
    });
  });

  it("takes the { tool, args } wrapper, --json output, and a block pasted with its Markdown fence", () => {
    const wrapped = { tool: "enclaus_post_task", status: "draft", finding: "x", args: proveArgs };
    expect(parseTaskDraft(JSON.stringify(wrapped)).ok).toBe(true);
    expect(parseTaskDraft(JSON.stringify({ address: ADDRESS, chainId: 4663, ...wrapped })).ok).toBe(true);
    const fenced = `### Draft task\n\n\`\`\`json\n${JSON.stringify(proveArgs, null, 2)}\n\`\`\`\n`;
    const result = parseTaskDraft(fenced);
    expect(result.ok && result.draft.address).toBe(ADDRESS);
  });

  it("reads invariant sides and ERC-20 / view measures", () => {
    const invariant = parseTaskDraft(JSON.stringify({ ...proveArgs, condition: { template: "invariant", lhs: "totalAssets()", op: "<=", rhs: "1000" } }));
    expect(invariant.ok && invariant.draft).toMatchObject({ template: "invariant", lhs: "totalAssets()", op: "<=", rhs: "1000" });
    const token = "0x" + "cd".repeat(20);
    const erc20 = parseTaskDraft(JSON.stringify({ ...proveArgs, condition: { template: "target-loses", measure: { kind: "erc20", token }, minDrop: "5" } }));
    expect(erc20.ok && erc20.draft).toMatchObject({ template: "target-loses", measure: { kind: "erc20", token }, minDrop: "5" });
    const view = parseTaskDraft(JSON.stringify({ ...proveArgs, condition: { template: "target-loses", measure: { kind: "view", address: token, signature: "balanceOf(address)", args: [ADDRESS] } } }));
    expect(view.ok && view.draft.measure).toEqual({ kind: "view", address: token, signature: "balanceOf(address)", args: [ADDRESS] });
  });

  it("skips placeholders and out-of-range values instead of filling them", () => {
    const result = parseTaskDraft(JSON.stringify({
      ...proveArgs,
      condition: { template: "invariant", lhs: "<a view call, e.g. totalAssets()>", op: ">=", rhs: "<value or view call>" },
      bountyUsdg: "500",
      maxAttempts: 4,
      deadlineHours: 1,
      summary: "<script>",
    }));
    expect(result.ok && result.skipped).toEqual(["lhs", "rhs", "bounty", "attempts", "deadline", "summary"]);
    expect(result.ok && result.draft).toEqual({ address: ADDRESS, template: "invariant", op: ">=" });
  });

  it("refuses text that is not a deployed-contract draft", () => {
    expect(parseTaskDraft("hello").ok).toBe(false);
    expect(parseTaskDraft(JSON.stringify({ condition: { template: "role-taken" } })).ok).toBe(false);
    expect(parseTaskDraft(JSON.stringify({ deployedContract: { address: "0x1234" } })).ok).toBe(false);
    expect(parseTaskDraft("{".repeat(30_000)).ok).toBe(false);
    const fundsLeave = parseTaskDraft(JSON.stringify({ deployedContract: { address: ADDRESS }, condition: { template: "funds-leave" } }));
    expect(fundsLeave.ok && fundsLeave.skipped).toEqual(["condition (funds-leave is for unreleased source only)"]);
  });
});

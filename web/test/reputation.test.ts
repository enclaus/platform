import { describe, expect, it } from "vitest";
import { pendingLines } from "../lib/reputation.ts";

describe("pendingLines", () => {
  it("picks paid tasks of known agents that have no line yet", () => {
    const paid = [
      { id: "a", worker: "0xAAaa000000000000000000000000000000000001", release_tx: "0x1" },
      { id: "b", worker: "0xaaaa000000000000000000000000000000000001", release_tx: "0x2" },
      { id: "c", worker: "0xbbbb000000000000000000000000000000000002", release_tx: "0x3" },
    ];
    const ids = { "0xaaaa000000000000000000000000000000000001": 7 };
    expect(pendingLines(paid, new Set(["a"]), ids)).toEqual([{ task: paid[1], agentId: 7 }]);
  });
});

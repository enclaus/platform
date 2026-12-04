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

describe("pickToLock", () => {
  it("takes the oldest request that is not from Kestrel", async () => {
    const { pickToLock } = await import("../lib/starter-approver.ts");
    const row = (id: string, worker: string) => ({ id, worker, worker_key: "ab", worker_key_v2: null, bounty_usdg: "1", commitment: "0x", deadline_hours: 72 });
    expect(pickToLock([row("a", "0x24E4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A"), row("b", "0x0000000000000000000000000000000000000001")])?.id).toBe("b");
    expect(pickToLock([row("a", "0x24e4e84da7f9efe14abdbbf16daf38a860a64c5a")])).toBeNull();
  });
});

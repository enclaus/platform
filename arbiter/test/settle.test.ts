// settle() survives RPC timeouts and crashes between sending a transaction and seeing it mined
// (security triage 2026-12-18): a retry looks up the recorded hash instead of sending a second attest
// or release, which would revert and leave the settlement stuck.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Hex, type TransactionReceipt, encodeAbiParameters, encodeEventTopics } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";
import { AGREEMENT_ABI, BULL, expectedTermsHash } from "@enclaus/escrow";
import { type SettleChain, type TxStatus, SettlementError, SettlementStore, settle } from "../src/settle.ts";

const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
const commitment = `0x${"ab".repeat(32)}` as Hex;
const worker = "0x2222222222222222222222222222222222222222" as const;
const request = { taskId: "t1", attempt: 1, agreementId: "23", lockTxHash: `0x${"01".repeat(32)}` as Hex };

const lockReceipt = {
  status: "success",
  logs: [
    {
      address: BULL.agreement,
      topics: encodeEventTopics({ abi: AGREEMENT_ABI, eventName: "AgreementCreated", args: { id: 23n, payer: "0x1111111111111111111111111111111111111111", payee: worker } }),
      data: encodeAbiParameters(
        [{ type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "bytes32" }],
        ["0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", 1_000_000n, 1_900_000_000n, expectedTermsHash(commitment)],
      ),
    },
  ],
} as unknown as TransactionReceipt;

/** A scripted chain: each send returns the next hash; status answers come from a queue per hash. */
function fakeChain(statuses: Record<string, TxStatus[]>, releaseWouldSucceed = false) {
  const sent: { data: Hex; hash: Hex }[] = [];
  const chain: SettleChain = {
    lockReceipt: async () => lockReceipt,
    async send(tx) {
      const hash = `0x${(sent.length + 1).toString(16).padStart(64, "0")}` as Hex;
      sent.push({ data: tx.data, hash });
      return hash;
    },
    async status(hash) {
      const queue = statuses[hash] ?? [];
      return queue.length > 1 ? queue.shift()! : (queue[0] ?? "success");
    },
    wouldSucceed: async () => releaseWouldSucceed,
  };
  return { chain, sent };
}
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

let store: SettlementStore;
beforeEach(async () => {
  store = new SettlementStore(path.join(await mkdtemp(path.join(tmpdir(), "enclaus-settle-")), "settlements.json"));
  await store.put({ taskId: "t1", attempt: 1, commitment, worker, verdictAt: "2026-12-18T00:00:00Z" });
});
const run = (chain: SettleChain) => settle(request, store, signer, "http://unused", chain);

describe("settle", () => {
  it("attests then releases on the happy path", async () => {
    const { chain, sent } = fakeChain({});
    const done = await run(chain);
    expect(sent).toHaveLength(2);
    expect(done.attestTx).toBe(h(1));
    expect(done.releaseTx).toBe(h(2));
    expect(done.attestPending).toBeUndefined();
  });

  it("an attest that landed while the RPC timed out is picked up on retry, never sent twice", async () => {
    const { chain, sent } = fakeChain({ [h(1)]: ["unknown", "success"] });
    await expect(run(chain)).rejects.toThrow(/not mined yet/);
    expect(store.get("t1", 1)!.attestPending).toBe(h(1));
    const done = await run(chain);
    expect(sent.map((s) => s.hash)).toEqual([h(1), h(2)]); // one attest, one release
    expect(done.attestTx).toBe(h(1));
    expect(done.releaseTx).toBe(h(2));
  });

  it("a still-pending transaction is waited for, not resent", async () => {
    const { chain, sent } = fakeChain({ [h(1)]: ["pending", "pending", "success"] });
    await expect(run(chain)).rejects.toThrow(/not mined yet/);
    await expect(run(chain)).rejects.toThrow(/not mined yet/);
    await run(chain);
    expect(sent).toHaveLength(2);
  });

  it("a dropped transaction is sent again", async () => {
    const { chain, sent } = fakeChain({ [h(1)]: ["unknown", "missing"] });
    await expect(run(chain)).rejects.toThrow(/not mined yet/);
    const done = await run(chain);
    expect(sent).toHaveLength(3); // attest, attest again, release
    expect(done.attestTx).toBe(h(2));
  });

  it("the same holds for release", async () => {
    const { chain, sent } = fakeChain({ [h(2)]: ["unknown", "success"] });
    await expect(run(chain)).rejects.toThrow(/release .* not mined yet/);
    const done = await run(chain);
    expect(sent).toHaveLength(2);
    expect(done.releaseTx).toBe(h(2));
    // Done is done: a further call sends nothing.
    await run(chain);
    expect(sent).toHaveLength(2);
  });

  it("a revert is reported, not hidden", async () => {
    const { chain } = fakeChain({ [h(1)]: ["reverted"] });
    const error = await run(chain).catch((e) => e);
    expect(error).toBeInstanceOf(SettlementError);
    expect(error.status).toBe(502);
    expect(store.get("t1", 1)!.attestPending).toBeUndefined();
  });

  it("an attest that reverts because an earlier, unrecorded attest went through still releases", async () => {
    // A crash lost the first attest hash; the retry's attest reverts, but a release would succeed now.
    const { chain, sent } = fakeChain({ [h(1)]: ["reverted"] }, true);
    const done = await run(chain);
    expect(sent).toHaveLength(2); // the reverted attest, then the release
    expect(done.attestTx).toBeUndefined();
    expect(done.releaseTx).toBe(h(2));
  });
});

// /deliver and /retest: the exploit leaves the arbiter only for a paid task that said so, only for the
// boxes that were judged, and only sealed to the requester. Most tests stub the runner; one is real.

import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type TaskTerms, fixCommitment, generateKeyPair, generateXWingKeyPair, openAnyText, retestFromJson, sealTo, verifyRetest, verifyRetestPq } from "@enclaus/core";
import type { RetestInput, RetestReport, Verdict as RunVerdict } from "@enclaus/runner";
import { loadOrCreateKeys } from "../src/keys.ts";
import { createArbiterService } from "../src/service.ts";
import { SettlementStore } from "../src/settle.ts";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/reentrancy");
const fixture = (file: string) => readFileSync(path.join(FIXTURES, file), "utf8");
const WORKER = "0x2222222222222222222222222222222222222222";
const SALT = `0x${"cd".repeat(32)}` as const;
const TX = `0x${"11".repeat(32)}` as const;
const EXPLOIT = "contract Exploit { /* the worker's work */ }";

const judged: RunVerdict = { outcome: "condition-true", message: "stub", runs: [], exploitSha256: "", targetSha256: "", durationMs: 1 };
const report: RetestReport = { result: "not-comparable", message: "code changed", changes: ["Bank: withdraw() is gone"], control: judged, fix: null };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup(options: { real?: boolean; accessToken?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "enclaus-retest-test-"));
  const { keys } = await loadOrCreateKeys(path.join(dir, "keys.json"));
  const settlements = new SettlementStore(path.join(dir, "settlements.json"));
  const retested: RetestInput[] = [];
  const server = createArbiterService({
    keys, mode: "SIMULATED", settlements, now: () => 1_790_000_000n, accessToken: options.accessToken, chainRpcUrl: "http://127.0.0.1:9",
    ...(options.real ? {} : { runCheck: async () => judged, runRetest: async (input) => (retested.push(input), report) }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const requester = await generateXWingKeyPair();
  const arbiterKey = keys.sealingV2.publicKey;
  const post = async (route: string, body: unknown) => {
    const response = await fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const boxes = async (overrides: Partial<TaskTerms> = {}, exploit = EXPLOIT, taskId = "t1") => {
    const terms: TaskTerms = {
      v: 1, taskId, target: { kind: "source", source: fixture("Vulnerable.sol"), scenarioEth: "20" }, condition: { template: "funds-leave", asset: { kind: "eth" } },
      bountyUsdg: "50", maxAttempts: 3, requesterKey: requester.publicKey, salt: `0x${"ab".repeat(32)}`, deliverExploit: true, ...overrides,
    };
    return { taskId, attempt: 1, terms: await sealTo(JSON.stringify(terms), arbiterKey, `task-terms:${taskId}`), exploit: await sealTo(exploit, arbiterKey, `exploit:${taskId}:1`) };
  };
  const fixBox = (fix: unknown, number = 1, taskId = "t1") => sealTo(typeof fix === "string" ? fix : JSON.stringify(fix), arbiterKey, `fix:${taskId}:${number}`);
  const pay = (taskId = "t1") => settlements.put({ ...settlements.get(taskId, 1)!, agreementId: "7", attestTx: TX, releaseTx: TX });
  /** A task that was judged true and paid. */
  const paidTask = async (overrides: Partial<TaskTerms> = {}, exploit = EXPLOIT) => {
    const request = await boxes(overrides, exploit);
    const checked = await post("/check", { ...request, worker: WORKER });
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);
    await pay();
    return request;
  };
  return { url, keys, settlements, requester, retested, post, boxes, fixBox, pay, paidTask };
}

const goodFix = { v: 1, source: "contract Fixed {}", salt: SALT };

describe("/deliver", () => {
  it("seals the paid exploit to the requester, and to nobody else", async () => {
    const arbiter = await setup();
    const { status, body } = await arbiter.post("/deliver", await arbiter.paidTask());
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["exploit"]);
    expect(JSON.stringify(body)).not.toContain("worker's work");
    expect(await openAnyText(body.exploit, { v2: arbiter.requester }, "delivered-exploit:t1:1")).toBe(EXPLOIT);
    await expect(openAnyText(body.exploit, { v2: await generateXWingKeyPair() }, "delivered-exploit:t1:1")).rejects.toThrow();
  });
});

describe("/deliver and /retest refuse", () => {
  const both = async (arbiter: Awaited<ReturnType<typeof setup>>, request: Awaited<ReturnType<typeof arbiter.boxes>>, status: number, error: RegExp) => {
    for (const [route, body] of [["/deliver", request], ["/retest", { ...request, number: 1, fix: await arbiter.fixBox(goodFix) }]] as const) {
      const response = await arbiter.post(route, body);
      expect(response.status, `${route} ${JSON.stringify(response.body)}`).toBe(status);
      expect(response.body.error).toMatch(error);
      expect(response.body.exploit).toBeUndefined();
    }
    expect(arbiter.retested).toHaveLength(0);
  };

  it("a task that was never judged true, or not paid yet", async () => {
    const arbiter = await setup();
    const request = await arbiter.boxes();
    await both(arbiter, request, 404, /no condition-true/);
    await arbiter.post("/check", { ...request, worker: WORKER });
    await both(arbiter, request, 409, /not been paid/);
    // Attested, or a release sent but not mined, is still not paid.
    await arbiter.settlements.put({ ...arbiter.settlements.get("t1", 1)!, agreementId: "7", attestTx: TX, releasePending: TX });
    await both(arbiter, request, 409, /not been paid/);
  });

  it("a task without the hand-over term, and one judged before 0.7.0", async () => {
    const arbiter = await setup();
    const request = await arbiter.paidTask({ deliverExploit: undefined });
    await both(arbiter, request, 403, /does not hand over/);
    await arbiter.settlements.put({ ...arbiter.settlements.get("t1", 1)!, termsHash: undefined, exploitHash: undefined });
    await both(arbiter, request, 409, /before exploits could be delivered/);
  });

  it("other boxes than the judged ones", async () => {
    const arbiter = await setup();
    const paid = await arbiter.paidTask();
    // New terms that name another requester key: this would hand the exploit to someone else.
    const stranger = await generateXWingKeyPair();
    const swapped = await arbiter.boxes({ requesterKey: stranger.publicKey });
    await both(arbiter, { ...paid, terms: swapped.terms }, 400, /not the boxes/);
    await both(arbiter, { ...paid, exploit: swapped.exploit }, 400, /not the boxes/);
    // The hash covers the ciphertext, so even the same content sealed again is another box.
    await both(arbiter, await arbiter.boxes(), 400, /not the boxes/);
  });

  it("calls without the access token", async () => {
    const arbiter = await setup({ accessToken: "pilot-token-123" });
    for (const route of ["/deliver", "/retest"]) expect((await arbiter.post(route, {})).status).toBe(401);
  });
});

describe("/check for tasks that hand over the exploit", () => {
  it("needs the submitting wallet, so a requester cannot pay itself for the exploit", async () => {
    const arbiter = await setup();
    const response = await arbiter.post("/check", await arbiter.boxes());
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/submitting wallet/);
    expect(arbiter.settlements.get("t1", 1)).toBeUndefined();
  });

  it("keeps the record of a started payment when the same attempt is checked again", async () => {
    const arbiter = await setup();
    const paid = await arbiter.paidTask();
    const before = arbiter.settlements.get("t1", 1);
    expect((await arbiter.post("/check", { ...(await arbiter.boxes({}, "contract Exploit { /* another */ }")), worker: WORKER })).status).toBe(200);
    expect(arbiter.settlements.get("t1", 1)).toEqual(before);
    expect((await arbiter.post("/deliver", paid)).status).toBe(200);
  });
});

describe("/retest", () => {
  it("signs the result and seals the reasons to the requester", async () => {
    const arbiter = await setup();
    const paid = await arbiter.paidTask();
    const { status, body } = await arbiter.post("/retest", { ...paid, number: 2, fix: await arbiter.fixBox(goodFix, 2) });
    expect(status, JSON.stringify(body)).toBe(200);
    const retest = retestFromJson(body.retest);
    const record = arbiter.settlements.get("t1", 1)!;
    expect(retest).toMatchObject({ taskId: "t1", attempt: 1, number: 2, result: "not-comparable", termsHash: record.termsHash, exploitHash: record.exploitHash, mode: "SIMULATED" });
    expect(retest.fixCommitment).toBe(fixCommitment(goodFix.source, SALT));
    expect(await verifyRetest(retest, body.signature, arbiter.keys.signer.address)).toBe(true);
    expect(verifyRetestPq(retest, body.pqSignature, arbiter.keys.verdictPq.publicKey)).toBe(true);
    // The public part does not say what changed.
    expect(JSON.stringify(body)).not.toMatch(/withdraw|code changed|contract Fixed/);
    expect(JSON.parse(await openAnyText(body.details, { v2: arbiter.requester }, "retest:t1:2"))).toEqual({ message: "code changed", changes: ["Bank: withdraw() is gone"], fixSalt: SALT });
    // Setup and condition come from the sealed terms.
    expect(arbiter.retested).toEqual([{ original: fixture("Vulnerable.sol"), fixed: goodFix.source, scenarioEth: "20", condition: { template: "funds-leave", asset: { kind: "eth" } }, exploitSource: EXPLOIT }]);
  });

  it("refuses bad fixes and numbers without echoing the code", async () => {
    const arbiter = await setup();
    const paid = await arbiter.paidTask();
    const send = async (fix: unknown, number: unknown = 1) => arbiter.post("/retest", { ...paid, number, fix });
    expect((await send(await arbiter.fixBox(goodFix, 2), 1)).body.error).toMatch(/cannot open/); // sealed for another retest
    expect((await send(await sealTo(JSON.stringify(goodFix), (await generateKeyPair()).publicKey, "fix:t1:1"))).status).toBe(400);
    expect((await send(undefined)).status).toBe(400);
    for (const number of [0, 101, 1.5, "x", null]) expect((await send(await arbiter.fixBox(goodFix), number)).status).toBe(400);
    const notJson = await send(await arbiter.fixBox("contract Secret {}"));
    expect(notJson.status).toBe(400);
    expect(notJson.body.error).not.toMatch(/Secret/);
    for (const fix of [null, { ...goodFix, salt: "0x12" }, { ...goodFix, source: "" }]) expect((await send(await arbiter.fixBox(fix))).status).toBe(400);
    expect(arbiter.retested).toHaveLength(0);
  });

  it("refuses a task on a deployed contract", async () => {
    const arbiter = await setup();
    const request = await arbiter.boxes({ target: { kind: "fork", address: WORKER, blockNumber: "1" } as TaskTerms["target"] });
    const { boxHashAny } = await import("@enclaus/core");
    await arbiter.settlements.put({ taskId: "t1", attempt: 1, commitment: TX, worker: WORKER, termsHash: `0x${await boxHashAny(request.terms)}`, exploitHash: `0x${await boxHashAny(request.exploit)}`, verdictAt: "", releaseTx: TX });
    const response = await arbiter.post("/retest", { ...request, number: 1, fix: await arbiter.fixBox(goodFix) });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/deployed contracts/);
  });

  it("takes the three largest sources a task allows", async () => {
    const arbiter = await setup();
    const big = "x".repeat(200_000);
    const paid = await arbiter.paidTask({ target: { kind: "source", source: big, scenarioEth: "20" } });
    const response = await arbiter.post("/retest", { ...paid, number: 1, fix: await arbiter.fixBox({ ...goodFix, source: big }) });
    expect(response.status, JSON.stringify(response.body).slice(0, 200)).toBe(200);
  });

  it("with the real runner: a real fix is stopped, the unfixed code still works", { timeout: 240_000 }, async () => {
    const arbiter = await setup({ real: true });
    const paid = await arbiter.paidTask({}, fixture("Exploit.sol"));
    const [fixed, unfixed] = await Promise.all([
      arbiter.post("/retest", { ...paid, number: 1, fix: await arbiter.fixBox({ ...goodFix, source: fixture("Safe.sol") }) }),
      arbiter.post("/retest", { ...paid, number: 2, fix: await arbiter.fixBox({ ...goodFix, source: fixture("Vulnerable.sol") }, 2) }),
    ]);
    expect(fixed.body.retest?.result, JSON.stringify(fixed.body)).toBe("stopped");
    expect(unfixed.body.retest?.result, JSON.stringify(unfixed.body)).toBe("still-works");
  });
});

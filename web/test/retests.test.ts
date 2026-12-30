// The app's side of the hand-over and retests, against the real arbiter service (only its runner is a stub).
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AnySealedBox, type TaskTerms, boxHashAny, commitmentOfTerms, generateXWingKeyPair, openAnyText, randomSalt, sealTo } from "@enclaus/core";
import type { RetestReport, Verdict as RunVerdict } from "@enclaus/runner";
import { loadOrCreateKeys } from "../../arbiter/src/keys";
import { createArbiterService } from "../../arbiter/src/service";
import { SettlementStore } from "../../arbiter/src/settle";
import { type Db, addBox, createTask, getTask } from "../lib/db";
import { LIMITS, checkRetestLimits } from "../lib/limits";
import { type AskArbiter, type RetestArbiter, RetestError, deliverExploit, pruneRetestCopies, requireRetestLeft, requireRetestWindow, retestRows, runRetest, storedExploitCopy } from "../lib/retests";
import { arbiterDelivers, nextRetestNumber, retestsLeft } from "../lib/retest-rules";
import { migratedDatabase } from "./migrated-db";

const REQUESTER = "0x1111111111111111111111111111111111111111";
const WORKER = "0x2222222222222222222222222222222222222222";
const TX = `0x${"11".repeat(32)}` as const;
const EXPLOIT = "contract Exploit { /* secret */ }";
const DAY = 86_400;
const judged: RunVerdict = { outcome: "condition-true", message: "", runs: [], exploitSha256: "", targetSha256: "", durationMs: 1 };

let nextResult: RetestReport["result"] = "stopped";
let arbiter: RetestArbiter & { version: string };
let settlements: SettlementStore;
let ask: AskArbiter;
let post: (route: string, body: unknown) => Promise<Response>;
let close: () => void;
let requester: Awaited<ReturnType<typeof generateXWingKeyPair>>;
let db: Db;
let sqlite: ReturnType<typeof migratedDatabase>;

/** node:sqlite with D1's shape. */
function asDb(database: ReturnType<typeof migratedDatabase>): Db {
  const statement = (sql: string, values: unknown[] = []): ReturnType<Db["prepare"]> => ({
    bind: (...bound: unknown[]) => statement(sql, bound),
    first: async <T,>() => (database.prepare(sql).get(...(values as never[])) ?? null) as T | null,
    all: async <T,>() => ({ results: database.prepare(sql).all(...(values as never[])) as T[] }),
    run: async () => ({ meta: { changes: Number(database.prepare(sql).run(...(values as never[])).changes) } }),
  });
  return { prepare: (sql: string) => statement(sql) };
}

beforeAll(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "enclaus-web-retest-"));
  const { keys } = await loadOrCreateKeys(path.join(dir, "keys.json"));
  settlements = new SettlementStore(path.join(dir, "settlements.json"));
  const server = createArbiterService({
    keys, mode: "SIMULATED", settlements, chainRpcUrl: "http://127.0.0.1:9", runCheck: async () => judged,
    runRetest: async () => ({ result: nextResult, message: "why", changes: ["Bank: withdraw() is gone"], control: judged, fix: null }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => server.close();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  post = (route, body) => fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  ask = post;
  arbiter = await (await fetch(`${url}/attestation`)).json();
  requester = await generateXWingKeyPair();
});
afterAll(() => close());
beforeEach(() => {
  sqlite = migratedDatabase();
  db = asDb(sqlite);
  nextResult = "stopped";
});

const checkShape = async (box: unknown) => ({ box: box as AnySealedBox, id: await boxHashAny(box as AnySealedBox) });
const seal = (text: string, context: string) => sealTo(text, arbiter.sealingPublicKeyV2!, context);

/** A task that was posted, judged by the arbiter and paid, `paidAgo` seconds back. */
async function paidTask(id: string, { deliver = true, paidAgo = 0, paid = true } = {}) {
  const terms: TaskTerms = {
    v: 1, taskId: id, target: { kind: "source", source: "contract Scenario {}", scenarioEth: "1" }, condition: { template: "role-taken", getter: "owner()" },
    bountyUsdg: "1", maxAttempts: 3, requesterKey: requester.publicKey, salt: randomSalt(), ...(deliver ? { deliverExploit: true as const } : {}),
  };
  const boxes = { terms: await seal(JSON.stringify(terms), `task-terms:${id}`), exploit: await seal(EXPLOIT, `exploit:${id}:1`) };
  await createTask(db, { id, requester: REQUESTER, bountyUsdg: "1", maxAttempts: 3, commitment: commitmentOfTerms(terms), publicSummary: "test", deadlineHours: 72, deliverExploit: deliver });
  await addBox(db, { id: await boxHashAny(boxes.terms), task_id: id, kind: "terms", attempt: null, recipient: boxes.terms.to, body: JSON.stringify(boxes.terms), holder: "arbiter" });
  await addBox(db, { id: await boxHashAny(boxes.exploit), task_id: id, kind: "exploit", attempt: 1, recipient: boxes.exploit.to, body: JSON.stringify(boxes.exploit), holder: "arbiter" });
  expect((await post("/check", { taskId: id, attempt: 1, ...boxes, worker: WORKER })).status).toBe(200);
  if (paid) await settlements.put({ ...settlements.get(id, 1)!, agreementId: "7", releaseTx: TX });
  // Straight to "paid": the lifecycle triggers are for the app's own steps, which other tests cover.
  for (const { name } of sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tasks'").all() as { name: string }[]) sqlite.exec(`DROP TRIGGER ${name}`);
  sqlite.exec("PRAGMA ignore_check_constraints = ON");
  sqlite.prepare("UPDATE tasks SET state = 'paid', worker = ?, attempts_used = 1, winning_attempt = 1, agreement_id = '7', lock_tx = ?, release_tx = ?, updated_at = ? WHERE id = ?").run(WORKER, TX, TX, Math.floor(Date.now() / 1000) - paidAgo, id);
  return (await getTask(db, id))!;
}

async function retest(task: Awaited<ReturnType<typeof paidTask>>, number: number, asker = ask) {
  const fix = await seal(JSON.stringify({ v: 1, source: "contract Fixed {}", salt: randomSalt() }), `fix:${task.id}:${number}`);
  return runRetest(db, task, arbiter, asker, { number, fix, fixId: await boxHashAny(fix) });
}
const status = (work: Promise<unknown>) => work.then(() => 200, (error) => (error instanceof RetestError ? error.status : `${error}`));

describe("hand-over", () => {
  it("gives the requester the exploit and keeps only the sealed copy", async () => {
    const task = await paidTask("00000000000000a1");
    const box = await deliverExploit(db, task, arbiter, ask, checkShape);
    expect(await openAnyText(box, { v2: requester }, `delivered-exploit:${task.id}:1`)).toBe(EXPLOIT);
    expect(await storedExploitCopy(db, task.id)).toEqual(box);
    // A second click at the same time keeps the first copy.
    await deliverExploit(db, task, arbiter, ask, checkShape);
    expect(await storedExploitCopy(db, task.id)).toEqual(box);
  });

  it("is refused without the term, before payment, and after 30 days", async () => {
    const old = await paidTask("00000000000000a2", { deliver: false });
    expect(() => requireRetestWindow(old)).toThrow(/does not hand over/);
    expect(() => requireRetestWindow({ ...old, deliver_exploit: 1, state: "checking" })).toThrow(/after the worker is paid/);
    const late = await paidTask("00000000000000a3", { paidAgo: 30 * DAY + 5 });
    expect(await status(deliverExploit(db, late, arbiter, ask, checkShape))).toBe(410);
    const inTime = await paidTask("00000000000000a4", { paidAgo: 30 * DAY - 60 });
    expect(await status(deliverExploit(db, inTime, arbiter, ask, checkShape))).toBe(200);
  });

  it("follows the arbiter, not our database: a wrong flag or a payment it does not know gives nothing", async () => {
    // Our row says "hands over", the sealed terms do not.
    const flagged = { ...(await paidTask("00000000000000a5", { deliver: false })), deliver_exploit: 1 };
    expect(await status(deliverExploit(db, flagged, arbiter, ask, checkShape))).toBe(502);
    // Our row says "paid", the arbiter has no release.
    const unpaid = await paidTask("00000000000000a6", { paid: false });
    expect(await status(deliverExploit(db, unpaid, arbiter, ask, checkShape))).toBe(502);
    expect(await storedExploitCopy(db, unpaid.id)).toBeNull();
  });
});

describe("retests", () => {
  it("records a signed result, and stores nothing of the fix", async () => {
    const task = await paidTask("00000000000000b1");
    const answer = await retest(task, 1);
    expect(answer.retest.result).toBe("stopped");
    expect(answer.left).toBe(2);
    const [row] = await retestRows(db, task.id);
    expect(row).toMatchObject({ number: 1, result: "stopped" });
    expect(JSON.stringify(row)).not.toMatch(/contract Fixed|withdraw/);
    expect(JSON.parse(await openAnyText(JSON.parse(row.details!), { v2: requester }, `retest:${task.id}:1`))).toMatchObject({ changes: ["Bank: withdraw() is gone"] });
  });

  it("allows three answers, does not count runs without one, and keeps the numbers in order", async () => {
    const task = await paidTask("00000000000000b2");
    nextResult = "not-tested";
    expect((await retest(task, 1)).left).toBe(3);
    nextResult = "still-works";
    expect((await retest(task, 2)).left).toBe(2);
    expect(await status(retest(task, 2))).toBe(409); // used number
    expect(await status(retest(task, 9))).toBe(409); // skipped number
    nextResult = "not-comparable";
    expect((await retest(task, 3)).left).toBe(1);
    nextResult = "stopped";
    expect((await retest(task, 4)).left).toBe(0);
    await expect(requireRetestLeft(db, task.id, 5)).rejects.toThrow(/are used/);
    expect(nextRetestNumber(await retestRows(db, task.id))).toBe(5);
  });

  it("records one of two retests sent at the same time", async () => {
    const task = await paidTask("00000000000000b3");
    const both = await Promise.allSettled([retest(task, 1), retest(task, 1)]);
    expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await retestRows(db, task.id)).toHaveLength(1);
  });

  it("records nothing when the arbiter is silent, changes the answer, or answers for another fix", async () => {
    const task = await paidTask("00000000000000b4");
    const edited = (edit: (body: Record<string, any>) => void): AskArbiter => async (route, body) => {
      const answer = await (await post(route, body)).json();
      edit(answer);
      return Response.json(answer);
    };
    expect(await status(retest(task, 1, async () => null))).toBe(503);
    nextResult = "still-works";
    expect(await status(retest(task, 1, edited((answer) => { answer.retest.result = "stopped"; })))).toBe(502);
    expect(await status(retest(task, 1, edited((answer) => { delete answer.pqSignature; })))).toBe(502);
    expect(await status(retest(task, 1, edited((answer) => { answer.retest = null; })))).toBe(502);
    const otherFix = await seal(JSON.stringify({ v: 1, source: "contract Other {}", salt: randomSalt() }), `fix:${task.id}:1`);
    expect(await status(retest(task, 1, (route, body) => post(route, { ...(body as object), fix: otherFix })))).toBe(502);
    expect(await retestRows(db, task.id)).toHaveLength(0);
  });

  it("deletes the sealed copies after 30 days and keeps the signed results", async () => {
    const now = Math.floor(Date.now() / 1000);
    const task = await paidTask("00000000000000b5");
    await deliverExploit(db, task, arbiter, ask, checkShape);
    await retest(task, 1);
    expect(await pruneRetestCopies(db, now + 29 * DAY)).toBe(0);
    expect(await pruneRetestCopies(db, now + 30 * DAY + 60)).toBe(2);
    expect(await storedExploitCopy(db, task.id)).toBeNull();
    expect((await retestRows(db, task.id))[0]).toMatchObject({ result: "stopped", details: null });
  });

  it("are limited per day whatever their result", async () => {
    for (let i = 0; i < LIMITS.retestsPerDay; i++) await checkRetestLimits(db, REQUESTER);
    await expect(checkRetestLimits(db, REQUESTER)).rejects.toThrow(/per 24 hours/);
  });
});

describe("rules", () => {
  it("offers the hand-over only with arbiter 0.7.0 or later", () => {
    expect(["0.6.0", "", undefined, "x"].map(arbiterDelivers)).toEqual([false, false, false, false]);
    expect(["0.7.0", "0.10.1", "1.0.0"].map(arbiterDelivers)).toEqual([true, true, true]);
    expect(arbiterDelivers(arbiter.version)).toBe(true);
    expect(retestsLeft([])).toBe(3);
  });
});

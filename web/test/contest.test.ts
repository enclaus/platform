// Open contests: the clear-text terms must be exactly what the commitment binds, and the per-wallet
// daily submission limit counts recorded attempts per task.
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { type TaskTerms, commitmentOfTerms } from "@enclaus/core";
import { contestTermsJson } from "../lib/contest.ts";
import { type Db, applyEvent, createTask, getTask } from "../lib/db.ts";
import { expiredContests, tidyContests } from "../lib/contest-payout.ts";
import { type CheckOutcome, type PendingCheck, readPendingCheck, savePendingCheck } from "../lib/contest-check.ts";
import { LIMITS, LimitError, checkContestSubmitLimits } from "../lib/limits.ts";
import { migratedDatabase } from "./migrated-db.ts";

const terms = (overrides: Partial<TaskTerms> = {}): TaskTerms => ({
  v: 1,
  taskId: "00000000000000c1",
  target: { kind: "source", source: "contract Scenario {}", scenarioEth: "20" },
  condition: { template: "funds-leave", asset: { kind: "eth" } },
  bountyUsdg: "2",
  maxAttempts: 1,
  requesterKey: "ab".repeat(32),
  salt: `0x${"cd".repeat(32)}`,
  contest: true,
  ...overrides,
});

describe("contest terms", () => {
  const task = (t: TaskTerms) => ({ id: "00000000000000c1", commitment: commitmentOfTerms(t), bountyUsdg: "2" });

  it("accepts terms that match the commitment and bounty", () => {
    const t = terms();
    expect(JSON.parse(contestTermsJson(t, task(t)))).toEqual(t);
  });

  it("refuses terms that are not a contest, do not match the commitment or name another bounty", () => {
    const t = terms();
    expect(() => contestTermsJson(undefined, task(t))).toThrow(/publicTerms/);
    const exclusive = terms({ contest: undefined });
    expect(() => contestTermsJson(exclusive, task(exclusive))).toThrow(/contest: true/);
    expect(() => contestTermsJson(terms({ bountyUsdg: "3" }), task(t))).toThrow(/commitment/);
    const other = terms({ bountyUsdg: "3" });
    expect(() => contestTermsJson(other, task(other))).toThrow(/different bounty/);
    expect(() => contestTermsJson(terms({ taskId: "00000000000000c2" }), task(t))).toThrow(/invalid contest terms/);
  });
});

function d1(sqlite: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...(params as never[])) as T) ?? null;
        },
        async all<T>() {
          return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] };
        },
        async run() {
          return { meta: { changes: Number(sqlite.prepare(sql).run(...(params as never[])).changes) } };
        },
      };
      return statement;
    },
  };
}

describe("contest submission limit", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  const wallet = "0x2222222222222222222222222222222222222222";
  const day = 1_796_000_000 - (1_796_000_000 % 86_400);
  beforeEach(async () => {
    sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id: "00000000000000c1", requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "contest", deadlineHours: 72 });
  });
  const attempt = (n: number, who: string, at: number) =>
    sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES ('00000000000000c1', ?, ?, 'condition-false', ?)").run(n, who, at);

  it("allows 5 per wallet per UTC day, counting only that wallet and that day", async () => {
    attempt(1, wallet, day - 10); // yesterday
    for (let n = 2; n < 2 + LIMITS.contestSubmitsPerDay - 1; n++) attempt(n, wallet.toUpperCase().replace("0X", "0x"), day + n);
    attempt(20, "0x3333333333333333333333333333333333333333", day + 30);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 100)).resolves.toBeUndefined();
    attempt(21, wallet, day + 40);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 100)).rejects.toThrow(LimitError);
    await expect(checkContestSubmitLimits(db, "00000000000000c1", wallet, day + 86_400)).resolves.toBeUndefined();
  });
});

describe("contest upkeep (cron)", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  const id = "00000000000000c1";
  beforeEach(async () => {
    sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id, requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "contest", deadlineHours: 72 });
    await applyEvent(db, id, "publish");
  });

  it("picks only open contests past their deadline", () => {
    const row = { id: "a", kind: "contest" as const, state: "open" as const, created_at: 1000, deadline_hours: 1 };
    expect(expiredContests([row, { ...row, id: "b", created_at: 2000 }, { ...row, id: "c", kind: "exclusive" }, { ...row, id: "d", state: "checking" }], 4600)).toEqual(["a"]);
  });

  it("expires an open contest after its deadline, and leaves a running one alone", async () => {
    const created = (await getTask(db, id))!.created_at;
    expect(await tidyContests(db, created + 71 * 3600)).toEqual([]);
    expect(await tidyContests(db, created + 72 * 3600)).toEqual([`${id} expired`]);
    expect((await getTask(db, id))!.state).toBe("expired");
  });

  it("reopens a check that died before recording, and finishes a recorded win", async () => {
    await applyEvent(db, id, "submit");
    sqlite.exec(`UPDATE tasks SET updated_at = 0 WHERE id = '${id}'`);
    const now = (await getTask(db, id))!.created_at + 3600;
    expect(await tidyContests(db, now)).toEqual([`${id} reopened after a stuck check`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "open", attempts_used: 1 });

    await applyEvent(db, id, "submit");
    sqlite.exec(`UPDATE tasks SET updated_at = 0 WHERE id = '${id}'`);
    sqlite.prepare("INSERT INTO attempts (task_id, attempt, worker, outcome, created_at) VALUES (?, 2, ?, 'condition-true', 1)").run(id, "0x2222222222222222222222222222222222222222");
    expect(await tidyContests(db, now)).toEqual([`${id} win recorded late`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "won", worker: "0x2222222222222222222222222222222222222222", winning_attempt: 2 });
  });
});

// The arbiter signed a verdict but its answer never reached the app (fetch timeout, request died):
// the attempt was kept (lib/contest-check.ts) and the cron asks the arbiter again instead of reopening.
describe("contest check recovery (cron)", () => {
  let sqlite: DatabaseSync;
  let db: Db;
  let now: number;
  const id = "00000000000000c1";
  const worker = "0x2222222222222222222222222222222222222222" as const;
  const box = (fill: string) => ({ v: 1 as const, alg: "X25519-HKDF-SHA256-AES256GCM" as const, epk: fill.repeat(64), to: fill.repeat(64), nonce: fill.repeat(24), ct: fill.repeat(40) });
  const pending: PendingCheck = { attempt: 1, worker, exploit: box("e") as never, exploitId: "e".repeat(64), tries: 0 };
  const signed = (outcome: "condition-true" | "condition-false"): CheckOutcome => ({
    kind: "verdict",
    verdict: { taskId: id, attempt: 1, outcome, worker } as never,
    verdictJson: { taskId: id, attempt: 1, outcome, worker },
    signature: "0xsig",
    pqSignature: "abcd",
    details: { id: "d".repeat(64), box: box("d") as never },
  });

  beforeEach(async () => {
    sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id, requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "contest", deadlineHours: 72 });
    await applyEvent(db, id, "publish");
    // A submission reserved attempt 1, kept the exploit, then lost the arbiter's answer.
    await applyEvent(db, id, "submit");
    await savePendingCheck(db, id, pending);
    sqlite.exec(`UPDATE tasks SET updated_at = 0 WHERE id = '${id}'`);
    now = (await getTask(db, id))!.created_at + 3600;
  });
  const stateRow = (key: string) => sqlite.prepare("SELECT value FROM arbiter_state WHERE key = ?").get(key) as { value: string } | undefined;

  it("records a win the arbiter signed for the kept attempt, for the wallet that sent it", async () => {
    const asked: number[] = [];
    const notes = await tidyContests(db, now, async (_task, kept) => (asked.push(kept.attempt), signed("condition-true")));
    expect(asked).toEqual([1]);
    expect(notes).toEqual([`${id} win recovered for ${worker} (attempt 1)`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "won", worker, winning_attempt: 1 });
    expect(sqlite.prepare("SELECT outcome, signature, pq_signature FROM attempts WHERE task_id = ? AND attempt = 1").get(id)).toEqual({ outcome: "condition-true", signature: "0xsig", pq_signature: "abcd" });
    expect((sqlite.prepare("SELECT kind FROM boxes WHERE task_id = ? ORDER BY kind").all(id) as { kind: string }[]).map((row) => row.kind)).toEqual(["exploit", "verdict-details"]);
    expect(await readPendingCheck(db, id)).toBeNull();
  });

  it("records a miss and reopens the contest", async () => {
    expect(await tidyContests(db, now, async () => signed("condition-false"))).toEqual([`${id} re-checked: condition-false, reopened`]);
    expect((await getTask(db, id))!).toMatchObject({ state: "open", attempts_used: 1 });
    expect(await readPendingCheck(db, id)).toBeNull();
  });

  it("finishes even when the first try stored the exploit box before it stopped", async () => {
    sqlite.prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, created_at) VALUES (?, ?, 'exploit', 1, ?, '{}', 1)").run(pending.exploitId, id, "e".repeat(64));
    expect(await tidyContests(db, now, async () => signed("condition-true"))).toEqual([`${id} win recovered for ${worker} (attempt 1)`]);
  });

  it("keeps the contest closed while the arbiter is starting, without counting a try", async () => {
    expect(await tidyContests(db, now, async () => "asleep")).toEqual([`${id} check kept; waiting for the arbiter to start`]);
    expect((await getTask(db, id))!.state).toBe("checking");
    expect((await readPendingCheck(db, id))!.tries).toBe(0);
  });

  it("keeps the attempt when no arbiter is reachable from the caller (no recheck given)", async () => {
    expect(await tidyContests(db, now)).toEqual([`${id} check kept for a re-check`]);
    expect((await getTask(db, id))!.state).toBe("checking");
  });

  it("reopens after 3 unanswered re-checks and leaves an alert that a signed win may exist", async () => {
    const silent = async (): Promise<CheckOutcome> => ({ kind: "no-answer", reason: "the arbiter did not answer in time" });
    expect(await tidyContests(db, now, silent)).toEqual([`${id} re-check got no answer (the arbiter did not answer in time); try 1 of 3`]);
    expect(await tidyContests(db, now, silent)).toEqual([`${id} re-check got no answer (the arbiter did not answer in time); try 2 of 3`]);
    expect((await getTask(db, id))!.state).toBe("checking");
    expect(await tidyContests(db, now, silent)).toEqual([`${id} reopened: no answer after 3 re-checks (the arbiter did not answer in time)`]);
    expect((await getTask(db, id))!.state).toBe("open");
    expect(stateRow(`contest-lost-check:${id}`)).toEqual({ value: `1|${worker}` });
    expect(sqlite.prepare("SELECT kind, attempt FROM task_events WHERE task_id = ?").get(id)).toEqual({ kind: "submit-failed", attempt: 1 });
  });

  it("counts a re-check that throws as one without an answer", async () => {
    expect(await tidyContests(db, now, async () => { throw new Error("network down"); })).toEqual([`${id} re-check got no answer (network down); try 1 of 3`]);
  });

  it("reopens at once when the arbiter refuses the attempt, with no alert", async () => {
    const refused = async (): Promise<CheckOutcome> => ({ kind: "refused", status: 400, message: "the arbiter refused the submission: cannot open a box" });
    expect(await tidyContests(db, now, refused)).toEqual([`${id} reopened: the arbiter refused the submission: cannot open a box`]);
    expect((await getTask(db, id))!.state).toBe("open");
    expect(stateRow(`contest-lost-check:${id}`)).toBeUndefined();
  });

  it("ignores a kept check for another attempt and reopens", async () => {
    await savePendingCheck(db, id, { ...pending, attempt: 7 });
    let asked = false;
    expect(await tidyContests(db, now, async () => ((asked = true), signed("condition-true")))).toEqual([`${id} reopened after a stuck check`]);
    expect(asked).toBe(false);
    expect(await readPendingCheck(db, id)).toBeNull();
  });

  it("leaves a check alone until it has been stuck for 15 minutes", async () => {
    sqlite.exec(`UPDATE tasks SET updated_at = ${now - 60} WHERE id = '${id}'`);
    expect(await tidyContests(db, now, async () => signed("condition-true"))).toEqual([]);
  });
});

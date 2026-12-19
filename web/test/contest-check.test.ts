// askArbiter decides between "a verdict to record", "refused: reopen" and "no answer: ask again".
// Getting that wrong either drops a signed win (treating a lost answer as a refusal) or records
// something the arbiter never signed, so each kind of reply is pinned here with a stubbed fetch.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Verdict, verdictToJson, verdictTypedData } from "@enclaus/core";
import { type Db, createTask } from "../lib/db.ts";
import { askArbiter } from "../lib/contest-check.ts";
import { migratedDatabase } from "./migrated-db.ts";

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

const id = "00000000000000c1";
const commitment = `0x${"ab".repeat(32)}` as const;
const worker = "0x2222222222222222222222222222222222222222" as const;
const signerAccount = privateKeyToAccount(generatePrivateKey());
const arbiter = { sealingPublicKey: "aa".repeat(32), sealingPublicKeyV2: null, signer: signerAccount.address } as never;
const box = (fill: string) => ({ v: 1, alg: "X25519-HKDF-SHA256-AES256GCM", epk: fill.repeat(64), to: fill.repeat(64), nonce: fill.repeat(24), ct: fill.repeat(40) });
const pending = { attempt: 1, worker, exploit: box("e") as never };
const env = { ARBITER_URL: "https://arbiter.test" };

async function signedReply(overrides: Partial<Verdict> = {}, by = signerAccount) {
  const verdict: Verdict = {
    taskId: id,
    attempt: 1,
    outcome: "condition-true",
    termsHash: `0x${"11".repeat(32)}`,
    exploitHash: `0x${"22".repeat(32)}`,
    commitment,
    mode: "enclave" as never,
    issuedAt: 1_796_000_000n,
    worker,
    ...overrides,
  };
  const signature = await by.signTypedData(verdictTypedData(verdict) as never);
  return { verdict: verdictToJson(verdict), signature, details: box("d") };
}

describe("askArbiter", () => {
  let db: Db;
  beforeEach(async () => {
    const sqlite = migratedDatabase();
    db = d1(sqlite);
    await createTask(db, { id, requester: "0x1111111111111111111111111111111111111111", kind: "contest", bountyUsdg: "2", maxAttempts: 1, commitment, publicSummary: "contest", deadlineHours: 72 });
    sqlite.prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, created_at) VALUES (?, ?, 'terms', NULL, ?, ?, 1)").run("f".repeat(64), id, "aa".repeat(32), JSON.stringify(box("a")));
  });
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
  const ask = () => askArbiter(env, db, { id, commitment }, arbiter, pending);

  it("returns a verified verdict that names this contest, attempt and wallet", async () => {
    reply(200, await signedReply());
    const outcome = await ask();
    expect(outcome.kind).toBe("verdict");
    if (outcome.kind === "verdict") expect(outcome.verdict).toMatchObject({ outcome: "condition-true", worker, attempt: 1 });
  });

  it("treats a timeout or dropped connection as no answer, never as a refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }));
    expect(await ask()).toMatchObject({ kind: "no-answer" });
  });

  it("treats a 5xx (gateway, or a failure after signing) as no answer", async () => {
    reply(502, { error: "bad gateway" });
    expect(await ask()).toMatchObject({ kind: "no-answer" });
    reply(500, { error: "internal error" });
    expect(await ask()).toMatchObject({ kind: "no-answer" });
  });

  it("treats a cut-off or detail-less answer as no answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"verdict\":", { status: 200 })));
    expect(await ask()).toMatchObject({ kind: "no-answer" });
    reply(200, { ...(await signedReply()), details: undefined });
    expect(await ask()).toMatchObject({ kind: "no-answer" });
  });

  it("refuses on a 4xx from the arbiter", async () => {
    reply(400, { error: "cannot open a box" });
    expect(await ask()).toEqual({ kind: "refused", status: 400, message: "the arbiter refused the submission: cannot open a box" });
  });

  it("refuses a verdict not signed by the arbiter, or for another wallet, attempt or commitment", async () => {
    reply(200, await signedReply({}, privateKeyToAccount(generatePrivateKey())));
    expect(await ask()).toMatchObject({ kind: "refused", status: 502 });
    reply(200, await signedReply({ worker: "0x3333333333333333333333333333333333333333" }));
    expect(await ask()).toMatchObject({ kind: "refused", status: 502 });
    reply(200, await signedReply({ attempt: 2 }));
    expect(await ask()).toMatchObject({ kind: "refused", status: 502 });
    reply(200, await signedReply({ commitment: `0x${"cd".repeat(32)}` }));
    expect(await ask()).toMatchObject({ kind: "refused", status: 409 });
  });

  it("refuses when no terms box is sealed to the current arbiter keys", async () => {
    const other = { sealingPublicKey: "bb".repeat(32), sealingPublicKeyV2: null, signer: signerAccount.address } as never;
    expect(await askArbiter(env, db, { id, commitment }, other, pending)).toMatchObject({ kind: "refused", status: 409 });
  });
});

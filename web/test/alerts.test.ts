// Alerts: a stuck payment and low gas are sent once, repeated only after 6 hours, then resolved.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../lib/db.ts";
import { createTask, newTaskId } from "../lib/db.ts";
import { runAlerts } from "../lib/alerts.ts";

function d1(sqlite: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values.map((v) => (v === undefined ? null : v));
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


let db: Db;
let sqlite: DatabaseSync;
const sent: string[] = [];
let lowGas = true;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_init.sql", "0002_refund_tx.sql", "0003_arbiter_state.sql", "0004_agreement_contract.sql", "0005_rate_events.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  db = d1(sqlite);
  sent.length = 0;
  lowGas = true;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("api.telegram.org")) {
      sent.push(JSON.parse(String(init?.body)).text);
      return new Response("{}", { status: 200 });
    }
    // The chain RPC: balances (0.0001 ETH when low, 1 ETH otherwise).
    return new Response(JSON.stringify({ result: lowGas ? "0x5af3107a4000" : "0xde0b6b3a7640000" }), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const env = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1", CHAIN_RPC_URL: "https://rpc.example" };
const HOUR = Date.UTC(2026, 11, 1, 10, 2) / 1000; // minute 2: an hourly run
const stuckTask = async (now: number) => {
  const task = await createTask(db, { id: newTaskId(), requester: "0x1111111111111111111111111111111111111111", bountyUsdg: "1", maxAttempts: 1, commitment: `0x${"ab".repeat(32)}`, publicSummary: "Exploit check", deadlineHours: 72 });
  sqlite.prepare("UPDATE tasks SET state = 'checking', updated_at = ? WHERE id = ?").run(now - 3600, task.id);
  return task.id;
};

describe("alerts", () => {
  it("sends each problem once, repeats after 6 hours, and says when it is resolved", async () => {
    const id = await stuckTask(HOUR);
    await runAlerts(env, db, HOUR);
    expect(sent.some((m) => m.includes(id) && m.includes("Payment not sent"))).toBe(true);
    expect(sent.filter((m) => m.includes("Low gas")).length).toBe(2);
    const first = sent.length;
    await runAlerts(env, db, HOUR + 300);
    expect(sent.length).toBe(first); // nothing new within 6 hours
    await runAlerts(env, db, HOUR + 6 * 3600 + 60);
    expect(sent.length).toBeGreaterThan(first); // due again
    sqlite.prepare("UPDATE tasks SET state = 'paid' WHERE id = ?").run(id);
    lowGas = false;
    await runAlerts(env, db, HOUR + 7 * 3600);
    expect(sent.filter((m) => m.includes("resolved")).length).toBe(3);
  });

  it("sends nothing without a Telegram chat configured", async () => {
    await stuckTask(HOUR);
    await runAlerts({ CHAIN_RPC_URL: "https://rpc.example" }, db, HOUR);
    expect(sent).toHaveLength(0);
  });
});

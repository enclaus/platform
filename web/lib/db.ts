// Data access for D1. Every state change goes through packages/core transition() and a
// compare-and-set UPDATE (WHERE state = the state we read), so two requests racing on the same task
// cannot both win, and the database triggers refuse anything the lifecycle forbids.

import { type TaskEvent, type TaskKind, type TaskProgress, type TaskState, recipientIdOf, transition } from "@enclaus/core";

/** The subset of Cloudflare's D1Database this module uses (also implemented by the test adapter). */
export interface Db {
  prepare(sql: string): Statement;
}
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export interface TaskRow {
  id: string;
  requester: string;
  /** "exclusive" (one approved worker) or "contest" (open to every wallet; see docs/plan-open-contest.md). */
  kind: TaskKind;
  state: TaskState;
  bounty_usdg: string;
  max_attempts: number;
  attempts_used: number;
  commitment: string;
  public_summary: string;
  chain_id: number;
  deadline_hours: number;
  agreement_id: string | null;
  agreement_expires_at: number | null;
  agreement_contract: string | null;
  worker: string | null;
  worker_key: string | null;
  /** The worker's format v2 (X-Wing) sealing key, when they gave one (migration 0010). */
  worker_key_v2: string | null;
  lock_tx: string | null;
  winning_attempt: number | null;
  release_tx: string | null;
  refund_tx: string | null;
  /** Contests: when the winning verdict landed (`worker` then holds the winner). */
  won_at: number | null;
  /** Contests only: the terms in the clear (JSON, checked against the commitment when posted). */
  public_terms: string | null;
  /** Contests only: whole tokens a wallet must hold to submit (a decimal string), or null for every wallet. */
  holder_min: string | null;
  /** 1: the requester gets the winning exploit once the worker is paid (migration 0016). Always 0 for contests. */
  deliver_exploit: number;
  created_at: number;
  updated_at: number;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- sign-in nonces

/** Records a nonce as used. Returns false if it was already used (a replay). */
export async function consumeNonce(db: Db, nonce: string, expiresAt: number): Promise<boolean> {
  await db.prepare("DELETE FROM used_nonces WHERE expires_at < ?").bind(nowSeconds()).run();
  const result = await db.prepare("INSERT OR IGNORE INTO used_nonces (nonce, expires_at) VALUES (?, ?)").bind(nonce, expiresAt).run();
  return result.meta.changes === 1;
}

// ---------------------------------------------------------------- tasks

export function newTaskId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface NewTask {
  /** Chosen by the browser, because the sealed terms are bound to it (context "task-terms:<id>"). */
  id: string;
  requester: string;
  bountyUsdg: string;
  maxAttempts: number;
  commitment: string;
  publicSummary: string;
  deadlineHours: number;
  /** Defaults to "exclusive". Contests are only posted by the starter wallet (checked in the API). */
  kind?: TaskKind;
  /** Contests only: the terms in the clear (JSON). */
  publicTerms?: string;
  /** Contests only: whole tokens a wallet must hold to submit (validated by parseHolderMin). */
  holderMin?: string;
  /** The requester gets the winning exploit after payment; the same term is in the sealed terms. */
  deliverExploit?: boolean;
}

export async function createTask(db: Db, task: NewTask): Promise<TaskRow> {
  const id = task.id;
  if (!/^[0-9a-f]{16}$/.test(id)) throw new ConflictError("task id must be 16 hex characters");
  const now = nowSeconds();
  await db
    .prepare(
      `INSERT INTO tasks (id, requester, kind, bounty_usdg, max_attempts, commitment, public_summary, deadline_hours, public_terms, holder_min, deliver_exploit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, task.requester, task.kind ?? "exclusive", task.bountyUsdg, task.maxAttempts, task.commitment, task.publicSummary, task.deadlineHours, task.publicTerms ?? null, task.holderMin ?? null, task.deliverExploit ? 1 : 0, now, now)
    .run();
  return (await getTask(db, id))!;
}

export function getTask(db: Db, id: string): Promise<TaskRow | null> {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
}

export async function tasksOf(db: Db, requester: string): Promise<TaskRow[]> {
  return (await db.prepare("SELECT * FROM tasks WHERE requester = ? ORDER BY created_at DESC LIMIT 100").bind(requester).all<TaskRow>()).results;
}

export async function openTasks(db: Db): Promise<TaskRow[]> {
  // Open contests come first, and stay listed while one submission is being checked.
  return (
    await db
      .prepare("SELECT * FROM tasks WHERE state = 'open' OR (kind = 'contest' AND state = 'checking') ORDER BY kind = 'contest' DESC, created_at DESC LIMIT 100")
      .all<TaskRow>()
  ).results;
}

export async function tasksForWorker(db: Db, worker: string): Promise<TaskRow[]> {
  return (await db.prepare("SELECT * FROM tasks WHERE worker = ? ORDER BY updated_at DESC LIMIT 100").bind(worker).all<TaskRow>()).results;
}

/** Columns an event may set alongside the state change. */
export interface EventFields {
  agreement_id?: string;
  agreement_expires_at?: number;
  agreement_contract?: string;
  worker?: string;
  worker_key?: string;
  worker_key_v2?: string;
  lock_tx?: string;
  winning_attempt?: number;
  release_tx?: string;
  refund_tx?: string;
  won_at?: number;
}
const EVENT_COLUMNS = new Set(["won_at", "agreement_id", "agreement_expires_at", "agreement_contract", "worker", "worker_key", "worker_key_v2", "lock_tx", "winning_attempt", "release_tx", "refund_tx"]);

/**
 * Applies a lifecycle event. `extra` sets other columns in the same UPDATE (e.g. worker and
 * worker_key on request, agreement_id on lock). Throws IllegalTransitionError if the lifecycle
 * forbids it, or ConflictError if the task changed since it was read.
 */
export async function applyEvent(db: Db, id: string, event: TaskEvent, extra: EventFields = {}): Promise<TaskRow> {
  const current = await getTask(db, id);
  if (!current) throw new ConflictError("no such task");
  const before: TaskProgress = { state: current.state, attemptsUsed: current.attempts_used, maxAttempts: current.max_attempts, kind: current.kind };
  const after = transition(before, event); // throws on an illegal event

  const sets = ["state = ?", "attempts_used = ?", "updated_at = ?"];
  const values: unknown[] = [after.state, after.attemptsUsed, nowSeconds()];
  for (const [column, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (!EVENT_COLUMNS.has(column)) throw new Error(`unexpected column ${column}`); // column names are never user input
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (event === "decline") sets.push("worker = NULL", "worker_key = NULL", "worker_key_v2 = NULL"); // the request is gone; the task is back on the market
  const result = await db
    .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ? AND state = ? AND attempts_used = ?`)
    .bind(...values, id, current.state, current.attempts_used)
    .run();
  if (result.meta.changes !== 1) throw new ConflictError("the task changed in the meantime, reload and try again");
  return (await getTask(db, id))!;
}

// ---------------------------------------------------------------- sealed boxes

/** Who a box is sealed to (migration 0013): person-sealed boxes are deleted after a task finishes (lib/retention.ts). */
export type BoxHolder = "arbiter" | "requester" | "worker";

export interface BoxRow {
  id: string;
  task_id: string;
  kind: "terms" | "exploit" | "verdict-details";
  attempt: number | null;
  recipient: string;
  body: string;
  /** NULL only for older terms boxes that are not the arbiter's copy. */
  holder: BoxHolder | null;
  created_at: number;
}

export async function addBox(db: Db, box: Omit<BoxRow, "created_at" | "holder"> & { holder: BoxHolder }): Promise<void> {
  await db
    .prepare("INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, holder, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(box.id, box.task_id, box.kind, box.attempt, box.recipient, box.body, box.holder, nowSeconds())
    .run();
}

export async function boxesOf(db: Db, taskId: string, kind: BoxRow["kind"], recipient?: string): Promise<BoxRow[]> {
  const sql = recipient
    ? "SELECT * FROM boxes WHERE task_id = ? AND kind = ? AND recipient = ? ORDER BY created_at"
    : "SELECT * FROM boxes WHERE task_id = ? AND kind = ? ORDER BY created_at";
  const statement = recipient ? db.prepare(sql).bind(taskId, kind, recipient) : db.prepare(sql).bind(taskId, kind);
  return (await statement.all<BoxRow>()).results;
}

/**
 * The terms box sealed to the arbiter, found by its X-Wing (v2) key id first, then its v1 key. A v2
 * box names its recipient by key id (recipientIdOf), so a lookup by the v1 key alone misses any task
 * or contest sealed with X-Wing (the default since 2026-12-04). Used by both submit paths.
 */
export async function findArbiterTerms(db: Db, taskId: string, arbiter: { sealingPublicKey: string; sealingPublicKeyV2?: string | null }): Promise<BoxRow | undefined> {
  if (arbiter.sealingPublicKeyV2) {
    const v2 = (await boxesOf(db, taskId, "terms", await recipientIdOf(arbiter.sealingPublicKeyV2)))[0];
    if (v2) return v2;
  }
  return (await boxesOf(db, taskId, "terms", arbiter.sealingPublicKey))[0];
}

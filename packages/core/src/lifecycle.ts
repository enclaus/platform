// Task lifecycle v2: the only allowed state changes, in one pure function.
// The API, the database triggers and the UI all follow this table.
//
// Why v2 (2026-11-30): a Bull agreement fixes its payee when it is created, so the bounty cannot be
// locked before a worker exists. The user chose "lock when a worker claims": the requester locks
// USDG with that worker as payee, so the money only ever sits in Bull's contract, never with us.
//
//   draft ─publish─▶ open ─request─▶ requested ─lock─▶ working ─submit─▶ checking ─conditionTrue─▶ paid
//                     ▲                 │                ▲                  │
//                     └──── decline ────┘                └─ conditionFalse ─┤ (attempts left)
//                                                                           └─ conditionFalse ─▶ exhausted
//   working | checking | exhausted ──deadlinePassed──▶ refunded   (money was locked: Bull refunds the requester)
//   draft | open | requested ──cancel──▶ cancelled                 (no money was ever locked)
//
// Open contest (2026-12-03, docs/plan-open-contest.md): a second table for public showcase tasks.
// Any wallet submits; no money is locked until someone wins, then the requester locks the bounty
// for the winner and the arbiter releases it at once.
//
//   draft ─publish─▶ open ─submit─▶ checking ─conditionFalse─▶ open
//                     │                └──win─▶ won ─lock─▶ paying ─conditionTrue─▶ paid
//                     ├──deadlinePassed──▶ expired     (no money was ever locked)
//                     └──cancel──▶ cancelled
//
// "draft": sealed in the browser, not public. "open": public metadata visible, no money locked.
// "exhausted": the worker used every attempt; the money stays locked to them until the agreement
// expires and is refunded. The requester can post the task again afterwards.

export const TASK_STATES = ["draft", "open", "requested", "working", "checking", "exhausted", "won", "paying", "paid", "refunded", "expired", "cancelled"] as const;

/** "exclusive": one approved worker, money locked when it is approved. "contest": anyone submits, paid after a win. */
export const TASK_KINDS = ["exclusive", "contest"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskState = (typeof TASK_STATES)[number];

export type TaskEvent =
  | "publish"
  | "request"
  | "decline"
  | "lock"
  | "submit"
  | "conditionTrue"
  | "conditionFalse"
  | "win"
  | "deadlinePassed"
  | "cancel";

export interface TaskProgress {
  state: TaskState;
  /** Exploit submissions used by the locked worker. Reset when a worker is locked in. */
  attemptsUsed: number;
  /** Attempts the worker gets, fixed at posting. In a contest: submissions per wallet per UTC day. */
  maxAttempts: number;
  /** Defaults to "exclusive". */
  kind?: TaskKind;
}

export const FINAL_STATES: ReadonlySet<TaskState> = new Set(["paid", "refunded", "expired", "cancelled"]);
/** States in which USDG is locked in the escrow agreement. */
export const FUNDED_STATES: ReadonlySet<TaskState> = new Set(["working", "checking", "exhausted"]);

export class IllegalTransitionError extends Error {
  constructor(state: TaskState, event: TaskEvent) {
    super(`Event "${event}" is not allowed in state "${state}"`);
    this.name = "IllegalTransitionError";
  }
}

/** Returns the task after the event, or throws if the event is not allowed in the current state. */
export function transition(task: TaskProgress, event: TaskEvent): TaskProgress {
  if (!Number.isInteger(task.maxAttempts) || task.maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${task.maxAttempts}`);
  }
  const { state } = task;
  const to = (next: TaskState, attemptsUsed = task.attemptsUsed): TaskProgress => ({ ...task, state: next, attemptsUsed });
  if (task.kind === "contest") return contestTransition(task, event, to);

  switch (event) {
    case "publish":
      if (state === "draft") return to("open");
      break;
    case "request":
      if (state === "open") return to("requested");
      break;
    case "decline":
      if (state === "requested") return to("open");
      break;
    case "lock":
      if (state === "requested") return to("working", 0);
      break;
    case "submit":
      if (state === "working" && task.attemptsUsed < task.maxAttempts) return to("checking", task.attemptsUsed + 1);
      break;
    case "conditionTrue":
      // Applied only once the arbiter's release transaction has succeeded: a signed true verdict
      // alone leaves the task in "checking" (see web/lib/settle.ts).
      if (state === "checking") return to("paid");
      break;
    case "conditionFalse":
      if (state === "checking") return to(task.attemptsUsed < task.maxAttempts ? "working" : "exhausted");
      break;
    case "deadlinePassed":
      if (FUNDED_STATES.has(state)) return to("refunded");
      break;
    case "cancel":
      if (state === "draft" || state === "open" || state === "requested") return to("cancelled");
      break;
  }
  throw new IllegalTransitionError(state, event);
}

/** The contest table. attemptsUsed counts every submission on the task (all wallets); the per-wallet
 *  daily cap (maxAttempts) is enforced by the app, which knows who submitted. */
function contestTransition(task: TaskProgress, event: TaskEvent, to: (next: TaskState, attemptsUsed?: number) => TaskProgress): TaskProgress {
  const { state } = task;
  switch (event) {
    case "publish":
      if (state === "draft") return to("open");
      break;
    case "submit":
      if (state === "open") return to("checking", task.attemptsUsed + 1);
      break;
    case "conditionFalse":
      if (state === "checking") return to("open");
      break;
    case "win":
      if (state === "checking") return to("won");
      break;
    case "lock":
      if (state === "won") return to("paying");
      break;
    case "conditionTrue":
      // The arbiter's release succeeded.
      if (state === "paying") return to("paid");
      break;
    case "deadlinePassed":
      // Only while nobody has won: a confirmed winner is always paid, even after the deadline.
      if (state === "open") return to("expired");
      break;
    case "cancel":
      if (state === "draft" || state === "open") return to("cancelled");
      break;
  }
  throw new IllegalTransitionError(state, event);
}

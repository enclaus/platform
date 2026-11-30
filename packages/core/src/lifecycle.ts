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
// "draft": sealed in the browser, not public. "open": public metadata visible, no money locked.
// "exhausted": the worker used every attempt; the money stays locked to them until the agreement
// expires and is refunded. The requester can post the task again afterwards.

export const TASK_STATES = ["draft", "open", "requested", "working", "checking", "exhausted", "paid", "refunded", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export type TaskEvent =
  | "publish"
  | "request"
  | "decline"
  | "lock"
  | "submit"
  | "conditionTrue"
  | "conditionFalse"
  | "deadlinePassed"
  | "cancel";

export interface TaskProgress {
  state: TaskState;
  /** Exploit submissions used by the locked worker. Reset when a worker is locked in. */
  attemptsUsed: number;
  /** Attempts the worker gets, fixed at posting. */
  maxAttempts: number;
}

export const FINAL_STATES: ReadonlySet<TaskState> = new Set(["paid", "refunded", "cancelled"]);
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

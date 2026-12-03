-- Open contest mode (docs/plan-open-contest.md). A task gets a `kind`: 'exclusive' (one approved
-- worker, bounty locked up front, unchanged) or 'contest' (any signed-in wallet may submit, the bounty
-- stays in the requester wallet until a win, then the cron locks it for the winner and settles).
--
-- New states for contests: 'won' (condition-true verdict recorded, payout not started), 'paying'
-- (agreement created for the winner, release pending) and 'expired' (deadline passed with no winner;
-- final, no money was ever locked). In a contest `worker` stays empty until the win and then holds the
-- winner's wallet; `won_at` is when the winning verdict landed. `public_terms` holds a contest's terms in
-- the clear (JSON, salt included, so anyone can recompute the commitment); exclusive tasks leave it empty.
--
-- SQLite cannot change a CHECK in place, so the table is rebuilt. Dropping tasks while boxes, attempts
-- and reputation_lines still reference it fails the foreign key check (deferring does not help: the
-- drop's implicit delete counts as a violation the rename never clears). So the three child tables are
-- copied aside, dropped, and recreated unchanged after tasks is rebuilt.

CREATE TABLE keep_boxes AS SELECT * FROM boxes;
CREATE TABLE keep_attempts AS SELECT * FROM attempts;
CREATE TABLE keep_reputation_lines AS SELECT * FROM reputation_lines;
DROP TABLE reputation_lines;
DROP TABLE attempts;
DROP TABLE boxes;

CREATE TABLE tasks_new (
  id             TEXT PRIMARY KEY,
  requester      TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'exclusive' CHECK (kind IN ('exclusive', 'contest')),
  state          TEXT NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft', 'open', 'requested', 'working', 'checking', 'exhausted',
                                  'won', 'paying', 'paid', 'refunded', 'cancelled', 'expired')),
  bounty_usdg    TEXT NOT NULL,
  max_attempts   INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  attempts_used  INTEGER NOT NULL DEFAULT 0 CHECK (attempts_used >= 0),
  commitment     TEXT NOT NULL,
  public_summary TEXT NOT NULL,
  chain_id       INTEGER NOT NULL DEFAULT 4663,
  deadline_hours INTEGER NOT NULL,
  agreement_id   TEXT,
  agreement_expires_at INTEGER,
  worker         TEXT,                                -- exclusive: the claiming worker; contest: the winner
  worker_key     TEXT,
  lock_tx        TEXT,
  winning_attempt INTEGER,
  release_tx     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  refund_tx      TEXT,
  agreement_contract TEXT,
  won_at         INTEGER,
  public_terms   TEXT CHECK (public_terms IS NULL OR length(public_terms) <= 300000),
  -- Contests count submissions from every wallet; their limits are per wallet per day (lib/limits.ts),
  -- so the task-wide cap applies to exclusive tasks only.
  CHECK (kind = 'contest' OR attempts_used <= max_attempts),
  CHECK (kind = 'contest' OR public_terms IS NULL)
);

INSERT INTO tasks_new (
  id, requester, kind, state, bounty_usdg, max_attempts, attempts_used, commitment, public_summary,
  chain_id, deadline_hours, agreement_id, agreement_expires_at, worker, worker_key, lock_tx,
  winning_attempt, release_tx, created_at, updated_at, refund_tx, agreement_contract
)
SELECT
  id, requester, 'exclusive', state, bounty_usdg, max_attempts, attempts_used, commitment, public_summary,
  chain_id, deadline_hours, agreement_id, agreement_expires_at, worker, worker_key, lock_tx,
  winning_attempt, release_tx, created_at, updated_at, refund_tx, agreement_contract
FROM tasks;

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX tasks_requester ON tasks (requester, created_at DESC);
CREATE INDEX tasks_state ON tasks (state, created_at DESC);

-- Paid, refunded, cancelled and expired are final: nothing about the task may change afterwards.
CREATE TRIGGER tasks_final_states_are_final
BEFORE UPDATE ON tasks
WHEN OLD.state IN ('paid', 'refunded', 'cancelled', 'expired')
BEGIN
  SELECT RAISE(ABORT, 'task is final');
END;

-- The child tables, exactly as 0001 and 0006 made them.
CREATE TABLE boxes (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks (id),
  kind       TEXT NOT NULL CHECK (kind IN ('terms', 'exploit', 'verdict-details')),
  attempt    INTEGER,
  recipient  TEXT NOT NULL,
  body       TEXT NOT NULL CHECK (length(body) <= 1000000),
  created_at INTEGER NOT NULL
);
CREATE INDEX boxes_task ON boxes (task_id, kind, attempt);

CREATE TABLE attempts (
  task_id      TEXT NOT NULL REFERENCES tasks (id),
  attempt      INTEGER NOT NULL,
  worker       TEXT NOT NULL,
  outcome      TEXT,
  verdict_json TEXT,
  signature    TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (task_id, attempt)
);

CREATE TABLE reputation_lines (
  task_id  TEXT PRIMARY KEY REFERENCES tasks (id),
  agent_id INTEGER NOT NULL,
  client   TEXT NOT NULL,
  tx       TEXT NOT NULL,
  at       INTEGER NOT NULL
);

INSERT INTO boxes (id, task_id, kind, attempt, recipient, body, created_at)
  SELECT id, task_id, kind, attempt, recipient, body, created_at FROM keep_boxes;
INSERT INTO attempts (task_id, attempt, worker, outcome, verdict_json, signature, created_at)
  SELECT task_id, attempt, worker, outcome, verdict_json, signature, created_at FROM keep_attempts;
INSERT INTO reputation_lines (task_id, agent_id, client, tx, at)
  SELECT task_id, agent_id, client, tx, at FROM keep_reputation_lines;
DROP TABLE keep_boxes;
DROP TABLE keep_attempts;
DROP TABLE keep_reputation_lines;

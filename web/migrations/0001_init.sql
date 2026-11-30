-- Enclaus schema v1 (D1 / SQLite), task lifecycle v2: the bounty is locked when a worker claims.
-- Only public metadata and ciphertext live here: task content, conditions and exploits exist only
-- as sealed boxes (JSON of packages/core SealedBox). The task lifecycle is enforced twice: the API
-- uses packages/core transition() with a compare-and-set UPDATE, and the triggers below refuse
-- illegal states and any change to a finished task.

-- Sign-in nonces that were already used, so a signed message cannot be replayed.
CREATE TABLE used_nonces (
  nonce      TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX used_nonces_expiry ON used_nonces (expires_at);

CREATE TABLE tasks (
  id             TEXT PRIMARY KEY,
  requester      TEXT NOT NULL,                       -- checksummed wallet address
  state          TEXT NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft', 'open', 'requested', 'working', 'checking', 'exhausted', 'paid', 'refunded', 'cancelled')),
  bounty_usdg    TEXT NOT NULL,                       -- decimal string, <= 50 in the pilot (checked in the API)
  max_attempts   INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  attempts_used  INTEGER NOT NULL DEFAULT 0 CHECK (attempts_used >= 0),
  commitment     TEXT NOT NULL,                       -- termsCommitment(terms, salt)
  public_summary TEXT NOT NULL,                       -- what workers may see before claiming
  chain_id       INTEGER NOT NULL DEFAULT 4663,
  deadline_hours INTEGER NOT NULL,
  agreement_id   TEXT,                                -- Bull agreement id once locked
  agreement_expires_at INTEGER,                       -- after this, the agreement can only be refunded
  worker         TEXT,                                -- worker who requested / holds the claim
  worker_key     TEXT,                                -- that worker's X25519 key: the requester seals the terms to it on lock
  lock_tx        TEXT,                                -- the transaction that created the agreement (the arbiter re-reads it)
  winning_attempt INTEGER,                            -- attempt with a signed condition-true verdict; the task stays
                                                      -- 'checking' until the arbiter's release transaction succeeds
  release_tx     TEXT,                                -- the arbiter's release transaction (state 'paid')
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  CHECK (attempts_used <= max_attempts)
);
CREATE INDEX tasks_requester ON tasks (requester, created_at DESC);
CREATE INDEX tasks_state ON tasks (state, created_at DESC);

-- Paid, refunded and cancelled are final: nothing about the task may change afterwards.
CREATE TRIGGER tasks_final_states_are_final
BEFORE UPDATE ON tasks
WHEN OLD.state IN ('paid', 'refunded', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'task is final');
END;

-- Sealed boxes. `kind` says what it is; `recipient` is the X25519 public key that can open it.
CREATE TABLE boxes (
  id         TEXT PRIMARY KEY,                        -- boxHash (sha256 hex)
  task_id    TEXT NOT NULL REFERENCES tasks (id),
  kind       TEXT NOT NULL CHECK (kind IN ('terms', 'exploit', 'verdict-details')),
  attempt    INTEGER,                                 -- for exploit and verdict boxes
  recipient  TEXT NOT NULL,
  body       TEXT NOT NULL CHECK (length(body) <= 1000000),
  created_at INTEGER NOT NULL
);
CREATE INDEX boxes_task ON boxes (task_id, kind, attempt);

-- One row per exploit submission, with the arbiter's signed verdict once checked.
CREATE TABLE attempts (
  task_id      TEXT NOT NULL REFERENCES tasks (id),
  attempt      INTEGER NOT NULL,
  worker       TEXT NOT NULL,
  outcome      TEXT,                                  -- runner outcome, null while checking
  verdict_json TEXT,
  signature    TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (task_id, attempt)
);

-- Exploit hand-over and retests after a fix (docs/plan-retest.md, step 3).
-- `deliver_exploit` = 1: once the worker is paid, the requester gets the winning exploit, sealed to
-- them, and may retest fixes with it. Workers see it before they ask for the task. The same flag is in
-- the sealed terms, and the arbiter acts on that copy; this one is only what the app shows and offers.
-- 0 for every task posted before: their exploits stay with the arbiter.

ALTER TABLE tasks ADD COLUMN deliver_exploit INTEGER NOT NULL DEFAULT 0 CHECK (deliver_exploit IN (0, 1));

-- The handed-over exploit, sealed to the requester. Deleted 30 days after payment (lib/retests.ts).
CREATE TABLE exploit_copies (
  task_id    TEXT PRIMARY KEY REFERENCES tasks (id),
  box_id     TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per finished retest. The fixed code is never stored, not even sealed: only its hashes, inside
-- the signed result. `details` (what changed) is sealed to the requester and cleared after 30 days.
CREATE TABLE retests (
  task_id      TEXT NOT NULL REFERENCES tasks (id),
  number       INTEGER NOT NULL CHECK (number BETWEEN 1 AND 100),
  result       TEXT NOT NULL CHECK (result IN ('still-works', 'stopped', 'not-comparable', 'not-tested')),
  retest_json  TEXT NOT NULL,
  signature    TEXT NOT NULL,
  pq_signature TEXT,
  details      TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (task_id, number)
);

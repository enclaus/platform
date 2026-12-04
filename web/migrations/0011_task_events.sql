-- Who took part in a task, beyond the attempts table (which holds only submissions that reached a
-- signed verdict). Two kinds of rows:
--   'request'        a wallet asked to take an exclusive task (the task row keeps only the latest one)
--   'submit-failed'  a contest submission that stopped before a verdict (arbiter refused or unreachable,
--                    bad seal, signature mismatch); `detail` is the error shown to the worker
-- Used for participant counts on the task pages and /app/finished, and so failed contest submissions
-- count toward the per-wallet daily limit (lib/limits.ts). Rows are never edited.

CREATE TABLE task_events (
  task_id TEXT NOT NULL REFERENCES tasks (id),
  wallet  TEXT NOT NULL,                 -- lower case
  kind    TEXT NOT NULL CHECK (kind IN ('request', 'submit-failed')),
  attempt INTEGER,
  detail  TEXT CHECK (detail IS NULL OR length(detail) <= 300),
  at      INTEGER NOT NULL
);

CREATE INDEX task_events_task ON task_events (task_id, kind, at);
CREATE INDEX task_events_wallet ON task_events (wallet, task_id, kind, at);

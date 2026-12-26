-- Who a sealed box is for (docs/plan-pq-v3.md, Part 1). The owner decided on 2026-12-15 that
-- person-sealed boxes (the requester's and the worker's copies of the terms, and the verdict details)
-- are deleted 30 days after a task is paid or refunded (lib/retention.ts, /docs/privacy). The
-- arbiter's copy of the terms and the exploits stay: the checks and the public proof rely on them.
-- `recipient` alone cannot tell them apart (a key id is just a hash), so new boxes name their holder.
--   'arbiter'    sealed to the arbiter's enclave key (terms copy, exploit)
--   'requester'  sealed to the requester (own terms copy, verdict details)
--   'worker'     sealed to the approved worker (terms copy at lock)
-- NULL only for older terms boxes that are not the arbiter's copy (backfill below): treated as a person's.

ALTER TABLE boxes ADD COLUMN holder TEXT CHECK (holder IS NULL OR holder IN ('arbiter', 'requester', 'worker'));

UPDATE boxes SET holder = 'arbiter' WHERE kind = 'exploit';
UPDATE boxes SET holder = 'requester' WHERE kind = 'verdict-details';
-- POST /api/tasks has always inserted the arbiter's terms box first, then the requester's; the worker's
-- comes later at lock. So the first terms row of each task is the arbiter's copy.
UPDATE boxes SET holder = 'arbiter'
WHERE kind = 'terms' AND rowid IN (SELECT MIN(rowid) FROM boxes WHERE kind = 'terms' GROUP BY task_id);

CREATE INDEX boxes_holder ON boxes (holder, kind);

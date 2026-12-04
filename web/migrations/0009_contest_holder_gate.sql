-- Holder-only contests (starter-tasks/README.md, tier B). A contest may require the submitting wallet to
-- hold a minimum of the Enclaus token at the moment it submits. `holder_min` is that minimum in whole
-- tokens as a plain decimal string ("1000000", "2500.5"); NULL means open to every wallet, as before.
--
-- It is an app-level access rule like TOKEN_ACCESS_MIN, not part of the terms commitment, so the arbiter
-- and the enclave image are unchanged. Only the starter wallet posts contests (checked in the API), and
-- only contests may carry a minimum (checked in the API; SQLite cannot add that CHECK to an existing table).

ALTER TABLE tasks ADD COLUMN holder_min TEXT;

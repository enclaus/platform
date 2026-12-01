-- Small key/value state for the enclave arbiter: the last verified attestation (so tasks can be
-- sealed while the enclave is stopped) and when it was last used (so it can be stopped when idle).
CREATE TABLE arbiter_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

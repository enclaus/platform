-- Rate limits before the app is opened: one row per counted action (post, request, submit, and
-- enclave starts under wallet '*'). Old rows are pruned as new ones are written.
CREATE TABLE rate_events (
  wallet TEXT NOT NULL,
  kind   TEXT NOT NULL,
  at     INTEGER NOT NULL
);
CREATE INDEX rate_events_lookup ON rate_events (wallet, kind, at);

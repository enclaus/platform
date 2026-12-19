-- Ecosystem listing requests (docs/plan-ecosystem.md). Anyone signed in may send one; the owner
-- reviews them by hand with scripts/ecosystem.ts. Only 'approved' rows are public, and only the
-- public columns (name, slug, website, x_handle, category, uses, description, verified, logo,
-- decided_at). contact, submitter, evidence and owner_note are never returned by any public route.
-- Rejected rows are deleted 30 days after the decision (cron, lib/ecosystem.ts).

CREATE TABLE ecosystem_requests (
  id          TEXT PRIMARY KEY,                -- random 16 hex
  slug        TEXT UNIQUE,                     -- set on approval
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  website     TEXT NOT NULL CHECK (length(website) <= 200),
  x_handle    TEXT CHECK (x_handle IS NULL OR length(x_handle) <= 15),   -- without the @
  contact     TEXT CHECK (contact IS NULL OR length(contact) <= 120),    -- private
  category    TEXT NOT NULL CHECK (category IN ('agent', 'app', 'tool', 'protocol')),
  uses        TEXT NOT NULL,                   -- JSON array of use ids (lib/ecosystem.ts USES)
  evidence    TEXT NOT NULL CHECK (length(evidence) <= 300),             -- private
  description TEXT NOT NULL CHECK (length(description) BETWEEN 20 AND 280),
  submitter   TEXT NOT NULL,                   -- lower-case wallet; private
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  verified    TEXT CHECK (verified IS NULL OR verified IN ('partner-key', 'onchain', 'paid-scans')),
  logo        TEXT,                            -- path under /ecosystem/, set once the file is deployed
  owner_note  TEXT,                            -- private
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER
);

CREATE INDEX ecosystem_status ON ecosystem_requests (status, decided_at);

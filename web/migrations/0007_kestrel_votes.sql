-- Holder benefit III, "steer Kestrel": a weekly vote on the next bug class Kestrel learns.
-- One row per wallet per week; a wallet may change its vote until the week closes (the last one counts).
-- week = the unix time of the week's Monday 00:00 UTC.
CREATE TABLE kestrel_votes (
  week       INTEGER NOT NULL,
  wallet     TEXT NOT NULL,              -- checksummed
  choice     TEXT NOT NULL,              -- a ballot id from web/lib/kestrel-vote.ts
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (week, wallet)
);

-- The count, written once by the cron after the week closes (the row is the guard against counting twice).
CREATE TABLE kestrel_vote_results (
  week       INTEGER PRIMARY KEY,
  block      INTEGER,                    -- the last block before the close; null when nobody voted
  tallies    TEXT NOT NULL,              -- JSON [{ "choice", "weight" (base units, string), "voters" }]
  winner     TEXT,                       -- null when nobody voted or every weight was zero
  counted_at INTEGER NOT NULL
);

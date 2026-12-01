-- ERC-8004 reputation lines written for paid tasks (one per task), so the writer never writes twice.
-- The first three were written from the treasury by scripts/reputation-writer.mjs on 2026-12-01.
CREATE TABLE reputation_lines (
  task_id  TEXT PRIMARY KEY REFERENCES tasks (id),
  agent_id INTEGER NOT NULL,
  client   TEXT NOT NULL,
  tx       TEXT NOT NULL,
  at       INTEGER NOT NULL
);
INSERT INTO reputation_lines (task_id, agent_id, client, tx, at) VALUES
  ('47449d012af9df24', 26739, '0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9', '0xb3c4e599d68e66ec84079e0731697324bd13cd15396428c8e586e6825c4e3547', 1796142000),
  ('a361b66e287fecb3', 26739, '0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9', '0x1ce7651c6932f72726b611b3d99dbaaa69cafa58194d2bc626d44d6a9f6430d2', 1796142000),
  ('4e37c1696f0a84a5', 26739, '0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9', '0x0927a1aa376f17651f81824077421cb66d0f875e6d7389ed2397a620e444889a', 1796142000);

// An in-memory SQLite database with every migration applied in order, like the live D1.
// 0006 seeds reputation lines for three real paid tasks that do not exist here, so foreign keys are
// off while migrating, those seed rows are removed, and foreign keys are switched on for the test.

import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const migrationsDir = new URL("../migrations/", import.meta.url);

export function migratedDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF");
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrationsDir), "utf8"));
  }
  sqlite.exec("DELETE FROM reputation_lines");
  sqlite.exec("PRAGMA foreign_keys = ON");
  return sqlite;
}

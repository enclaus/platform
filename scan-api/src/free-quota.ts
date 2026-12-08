// Free scans per wallet per UTC day, kept in a small SQLite file (Node's built-in node:sqlite) on the
// data volume, so a restart does not hand out extra free scans. A scan is counted only when it is about
// to run (take), never when it is merely asked for (left), so a refused or unscannable request costs
// nothing.
import { DatabaseSync } from "node:sqlite";

export interface FreeQuota {
  /** Free scans the wallet has left on `day` (YYYY-MM-DD, UTC). */
  left(wallet: string, day: string): number;
  /** Uses one free scan; false when none is left (checked and counted in one statement). */
  take(wallet: string, day: string): boolean;
  /** Gives one back after a take, when nothing was actually scanned. Never goes below zero. */
  release(wallet: string, day: string): void;
  readonly perDay: number;
  /** Closes the file (tests; Windows will not delete an open database). */
  close(): void;
}

export function openFreeQuota(file: string, perDay: number): FreeQuota {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS free_scans (
    wallet TEXT NOT NULL,
    day    TEXT NOT NULL,
    used   INTEGER NOT NULL,
    PRIMARY KEY (wallet, day)
  )`);
  // Old days are of no use once they have passed; keep a week for looking back.
  db.prepare("DELETE FROM free_scans WHERE day < date('now', '-7 days')").run();
  const read = db.prepare("SELECT used FROM free_scans WHERE wallet = ? AND day = ?");
  const insert = db.prepare("INSERT INTO free_scans (wallet, day, used) VALUES (?, ?, 1) ON CONFLICT (wallet, day) DO UPDATE SET used = used + 1 WHERE used < ?");
  const giveBack = db.prepare("UPDATE free_scans SET used = used - 1 WHERE wallet = ? AND day = ? AND used > 0");
  const key = (wallet: string) => wallet.toLowerCase();
  return {
    perDay,
    left(wallet, day) {
      const row = read.get(key(wallet), day) as { used: number } | undefined;
      return Math.max(0, perDay - (row?.used ?? 0));
    },
    take(wallet, day) {
      if (perDay <= 0) return false;
      return insert.run(key(wallet), day, perDay).changes > 0;
    },
    release(wallet, day) {
      giveBack.run(key(wallet), day);
    },
    close: () => db.close(),
  };
}

// Daily usage counts for the scan API, kept in a small SQLite file on the data volume so they survive
// a redeploy (container logs do not). Numbers only: no address, IP, wallet, source or exploit is stored.
//   node scan-api/src/usage-stats.ts <usage.sqlite> [days]   prints the last days (default 14)
import { DatabaseSync } from "node:sqlite";

/** What gets counted. "-empty" means the scan tried nothing (the contract could not be set up). */
export const USAGE_EVENTS = [
  "address-scan",
  "address-scan-empty",
  "partner-scan",
  "partner-scan-empty",
  "free-scan",
  "paid-scan",
  "found",
  "offer",
  "refused",
  // Counted on top of address-scan / partner-scan (not instead), for scans sent by a known integration,
  // named by its X-Enclaus-Client header (<client>/<version>): the Enclaus pack for Aeon, and the
  // Mortise SDK / MCP server. A daily number only, like the rest.
  "aeon-pack-scan",
  "mortise-scan",
] as const;
export type UsageEvent = (typeof USAGE_EVENTS)[number];

export interface UsageStats {
  /** Adds one to `event` on `day` (YYYY-MM-DD, UTC). Never throws: counting must not break a scan. */
  count(event: UsageEvent, day: string): void;
  /** Rows for the last `days` days, newest first. */
  recent(days: number): Array<{ day: string; event: UsageEvent; n: number }>;
  close(): void;
}

export function openUsageStats(file: string): UsageStats {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS usage (
    day   TEXT NOT NULL,
    event TEXT NOT NULL,
    n     INTEGER NOT NULL,
    PRIMARY KEY (day, event)
  )`);
  const add = db.prepare("INSERT INTO usage (day, event, n) VALUES (?, ?, 1) ON CONFLICT (day, event) DO UPDATE SET n = n + 1");
  const read = db.prepare("SELECT day, event, n FROM usage WHERE day >= date('now', ?) ORDER BY day DESC, event");
  return {
    count(event, day) {
      try {
        add.run(day, event);
      } catch (error) {
        console.error("usage count failed:", (error as Error).message);
      }
    },
    recent(days) {
      return read.all(`-${Math.max(0, Math.floor(days) - 1)} days`) as Array<{ day: string; event: UsageEvent; n: number }>;
    },
    close: () => db.close(),
  };
}

// CLI: a plain table, one row per day.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("usage-stats.ts")) {
  const file = process.argv[2];
  if (file) {
    const stats = openUsageStats(file);
    const rows = stats.recent(Number(process.argv[3] ?? 14));
    const days = [...new Set(rows.map((row) => row.day))];
    console.log(["day", ...USAGE_EVENTS].join("\t"));
    for (const day of days) {
      console.log([day, ...USAGE_EVENTS.map((event) => rows.find((row) => row.day === day && row.event === event)?.n ?? 0)].join("\t"));
    }
    if (days.length === 0) console.log("(no usage recorded yet)");
    stats.close();
  }
}

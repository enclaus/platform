// Shareable results of scans by address (GET /v1/scan-address/<address>), kept in a small SQLite file on
// the data volume so a link keeps working after a redeploy. Only two kinds of result are ever kept:
// "none found" and "could not check". A scan where an attack worked is never stored and gets no link, so
// there is no public page and no public hint for it (owner's rule, 2026-12-23).
// Nothing about the caller is kept (no IP, no partner name): only what the answer already said about a
// public, verified contract.
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type SharedOutcome = "none-found" | "could-not-check";

export interface SharedResult {
  id: string;
  /** ISO time the scan answered, UTC. */
  scannedAt: string;
  address: string;
  outcome: SharedOutcome;
  contractName?: string;
  compiler?: string;
  /** Set when the address is a proxy and the contract behind it was scanned. */
  proxy?: string;
  implementation?: string;
  /** Candidate exploits Kestrel ran (none found). */
  tried?: number;
  conditionsChecked?: unknown[];
  summary?: string;
  /** Could not check: the answer's message, kind, stage and advice (could-not-check.ts). */
  message?: string;
  kind?: string;
  step?: string;
  nextStep?: string;
}

export interface ScanResults {
  /** Stores a result and returns its id, or null for anything that must not be shared. */
  save(result: Omit<SharedResult, "id" | "scannedAt">, now?: Date): string | null;
  /** The stored result, or null when the id is unknown or older than the retention. */
  get(id: string): SharedResult | null;
  /** Base of the public page, e.g. https://enclaus.dev/app/scan/ (the id is appended). */
  readonly pageUrl: string;
  close(): void;
}

/** 16 random bytes, base64url: not guessable, so only the person who scanned can hand a link out. */
const newId = () => randomBytes(16).toString("base64url");
export const RESULT_ID = /^[A-Za-z0-9_-]{22}$/;

export function openScanResults(file: string, options: { retentionDays?: number; pageUrl?: string } = {}): ScanResults {
  const retentionDays = options.retentionDays ?? 90;
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS scan_results (
    id         TEXT PRIMARY KEY,
    scanned_at TEXT NOT NULL,
    body       TEXT NOT NULL
  )`);
  const prune = db.prepare(`DELETE FROM scan_results WHERE scanned_at < ?`);
  const insert = db.prepare("INSERT INTO scan_results (id, scanned_at, body) VALUES (?, ?, ?)");
  const read = db.prepare("SELECT scanned_at, body FROM scan_results WHERE id = ?");
  const oldest = (now: Date) => new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  prune.run(oldest(new Date()));
  return {
    pageUrl: options.pageUrl ?? "https://enclaus.dev/app/scan/",
    save(result, now = new Date()) {
      if (result.outcome !== "none-found" && result.outcome !== "could-not-check") return null;
      const id = newId();
      const scannedAt = now.toISOString();
      insert.run(id, scannedAt, JSON.stringify({ ...result, id, scannedAt }));
      // Old links expire; pruning on write keeps the file small without a timer.
      prune.run(oldest(now));
      return id;
    },
    get(id) {
      if (!RESULT_ID.test(id)) return null;
      const row = read.get(id) as { scanned_at: string; body: string } | undefined;
      if (!row || row.scanned_at < oldest(new Date())) return null;
      return JSON.parse(row.body) as SharedResult;
    },
    close: () => db.close(),
  };
}

/**
 * What a scan by address answered, turned into a shareable result, or null when it must not be shared:
 * an attack worked (found: true), or the answer is not a result at all (quota, busy, a lookup service that
 * could not be reached, an unknown partner key).
 */
export function sharedResultOf(status: number, body: Record<string, unknown>, address: string): Omit<SharedResult, "id" | "scannedAt"> | null {
  if (body.found === true) return null;
  const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : undefined);
  const common = { address, contractName: text("contractName"), compiler: text("compiler"), proxy: text("proxy"), implementation: text("implementation") };
  if (status === 200 && body.found === false && typeof body.tried === "number" && body.tried > 0) {
    return { ...common, outcome: "none-found", tried: body.tried, conditionsChecked: Array.isArray(body.conditionsChecked) ? body.conditionsChecked : undefined, summary: text("summary") };
  }
  // A could-not-check is shared only when its kind is one Kestrel explains (it then carries a step).
  // 503 (lookup service unreachable, busy) is a "try again", not a result about the contract.
  if ((status === 400 || status === 422 || status === 504) && text("kind") && text("step")) {
    return { ...common, outcome: "could-not-check", message: text("error"), kind: text("kind"), step: text("step"), nextStep: text("nextStep") };
  }
  return null;
}

// Ecosystem listing requests (docs/plan-ecosystem.md, migration 0012). A signed-in wallet sends a
// request; the owner approves or rejects it by hand (scripts/ecosystem.ts); /ecosystem and
// GET /api/ecosystem show approved rows only. No Next imports: the cron's cleanup uses this too.
//
// Private columns (contact, submitter, evidence, owner_note) are never selected for public output:
// PUBLIC_COLUMNS is the only column list the public reads use.

import type { Db } from "./db";
import { LimitError, takeSlot } from "./limits";

export const CATEGORIES = ["agent", "app", "tool", "protocol"] as const;
export type Category = (typeof CATEGORIES)[number];

/** How a project uses Enclaus: id → label shown on the card and the form. */
export const USES = {
  mcp: "MCP server",
  sdk: "SDK",
  x402: "x402 scan API",
  address: "Scan by address",
  "partner-key": "Partner key",
  tasks: "Sealed tasks or contests",
} as const;
export type UseId = keyof typeof USES;
/** The form offers these; "partner-key" is set by the owner only. */
export const FORM_USES: UseId[] = ["mcp", "sdk", "x402", "address", "tasks"];

/** The owner's "Verified use" label and its named source. */
export const VERIFIED = {
  "partner-key": "partner key",
  onchain: "tasks on chain",
  "paid-scans": "paid scans",
} as const;
export type VerifiedId = keyof typeof VERIFIED;

export const ECOSYSTEM_LIMITS = { requestsPerWalletPerDay: 3, pendingMax: 50, rejectedKeepDays: 30 } as const;

export interface EcosystemInput {
  name: string;
  website: string;
  xHandle: string | null;
  contact: string | null;
  category: Category;
  uses: UseId[];
  evidence: string;
  description: string;
}

export interface EcosystemEntry {
  slug: string;
  name: string;
  website: string;
  xHandle: string | null;
  category: Category;
  uses: UseId[];
  description: string;
  verified: VerifiedId | null;
  logo: string | null;
  listedAt: number;
}

export class EcosystemInputError extends Error {}

const PUBLIC_COLUMNS = "slug, name, website, x_handle, category, uses, description, verified, logo, decided_at";

/** Trims, folds whitespace and refuses markup and control characters. */
function plain(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") throw new EcosystemInputError(`${field} is required`);
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length < min || text.length > max) throw new EcosystemInputError(`${field} must be ${min} to ${max} characters`);
  if (/[<>\u0000-\u001f\u007f]/.test(text)) throw new EcosystemInputError(`${field} cannot contain < or >`);
  return text;
}

function optionalPlain(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return null;
  return plain(value, field, 1, max);
}

function httpsUrl(value: unknown): string {
  const text = plain(value, "website", 8, 200);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EcosystemInputError("website must be a full https:// address");
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".")) throw new EcosystemInputError("website must be a full https:// address");
  return url.toString().replace(/\/$/, "");
}

/** Validates a request body from the form. Throws EcosystemInputError with a message for the user. */
export function parseEcosystemInput(body: unknown): EcosystemInput {
  const input = (body ?? {}) as Record<string, unknown>;
  const name = plain(input.name, "project name", 2, 60);
  const website = httpsUrl(input.website);
  let xHandle = optionalPlain(input.xHandle, "X handle", 16);
  if (xHandle !== null) {
    xHandle = xHandle.replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{1,15}$/.test(xHandle)) throw new EcosystemInputError("X handle must be 1 to 15 letters, digits or _");
  }
  const contact = optionalPlain(input.contact, "contact", 120);
  if (!CATEGORIES.includes(input.category as Category)) throw new EcosystemInputError("choose a category");
  const rawUses = Array.isArray(input.uses) ? input.uses : [];
  const uses = FORM_USES.filter((id) => rawUses.includes(id));
  if (uses.length === 0) throw new EcosystemInputError("choose at least one way you use Enclaus");
  if (uses.length !== new Set(rawUses).size) throw new EcosystemInputError("unknown use in the list");
  const evidence = plain(input.evidence, "evidence", 4, 300);
  const description = plain(input.description, "description", 20, 280);
  return { name, website, xHandle, contact, category: input.category as Category, uses, evidence, description };
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Stores a pending request after the per-wallet and queue limits. Returns its id. */
export async function submitEcosystemRequest(db: Db, wallet: string, input: EcosystemInput, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM ecosystem_requests WHERE status = 'pending'").first<{ n: number }>();
  if (Number(pending?.n ?? 0) >= ECOSYSTEM_LIMITS.pendingMax) throw new LimitError("the review queue is full; try again in a few days");
  await takeSlot(db, wallet, "ecosystem", 86_400, ECOSYSTEM_LIMITS.requestsPerWalletPerDay, `at most ${ECOSYSTEM_LIMITS.requestsPerWalletPerDay} requests per wallet per 24 hours`, nowSec);
  const id = randomId();
  await db
    .prepare(
      `INSERT INTO ecosystem_requests (id, name, website, x_handle, contact, category, uses, evidence, description, submitter, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.name, input.website, input.xHandle, input.contact, input.category, JSON.stringify(input.uses), input.evidence, input.description, wallet.toLowerCase(), nowSec)
    .run();
  return id;
}

interface PublicRow {
  slug: string;
  name: string;
  website: string;
  x_handle: string | null;
  category: Category;
  uses: string;
  description: string;
  verified: VerifiedId | null;
  logo: string | null;
  decided_at: number;
}

function parseUses(text: string): UseId[] {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? (list.filter((id) => typeof id === "string" && id in USES) as UseId[]) : [];
  } catch {
    return [];
  }
}

/** Approved entries, newest approval first: public fields only. */
export async function approvedEntries(db: Db): Promise<EcosystemEntry[]> {
  const rows = (
    await db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM ecosystem_requests WHERE status = 'approved' AND slug IS NOT NULL ORDER BY decided_at DESC, slug`).all<PublicRow>()
  ).results;
  return rows.map((row) => ({
    slug: row.slug,
    name: row.name,
    website: row.website,
    xHandle: row.x_handle,
    category: row.category,
    uses: parseUses(row.uses),
    description: row.description,
    verified: row.verified && row.verified in VERIFIED ? row.verified : null,
    logo: row.logo && /^\/ecosystem\/[a-z0-9-]+\.(png|jpg|webp|svg)$/.test(row.logo) ? row.logo : null,
    listedAt: row.decided_at,
  }));
}

/** Cron: deletes rejected requests 30 days after the decision. Returns a summary line. */
export async function pruneRejectedRequests(db: Db, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const cutoff = nowSec - ECOSYSTEM_LIMITS.rejectedKeepDays * 86_400;
  const result = await db.prepare("DELETE FROM ecosystem_requests WHERE status = 'rejected' AND decided_at < ?").bind(cutoff).run();
  const removed = Number(result.meta.changes ?? 0);
  return removed ? `removed ${removed} rejected` : "nothing to do";
}

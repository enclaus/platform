// The owner's review tool for ecosystem listing requests (docs/plan-ecosystem.md, migration 0012).
// Runs `wrangler d1 execute enclaus-db` under the owner's own Cloudflare login: there is no admin
// page on the site. Add --local to work on the local preview database instead of production.
//
//   node scripts/ecosystem.ts list [--all]                 pending requests (--all: every request)
//   node scripts/ecosystem.ts show <id>                    one request, private fields included
//   node scripts/ecosystem.ts approve <id> --slug <slug> [--verified partner-key|onchain|paid-scans] [--note <text>]
//   node scripts/ecosystem.ts reject <id> [--note <text>]
//   node scripts/ecosystem.ts add --slug <slug> --name <name> --website <https://…> --category agent|app|tool|protocol
//                                 --uses mcp,sdk,x402,address,partner-key,tasks --description <text>
//                                 [--x <handle>] [--verified <source>] [--note <text>]
//                                 a listing the owner adds directly (seeds), approved at once
//   node scripts/ecosystem.ts verified <slug> <source|none>  change the "Verified use" label
//   node scripts/ecosystem.ts logo <slug> <file|none>      set the logo to /ecosystem/<file> (deploy the file in web/public/ecosystem/ first)
//   node scripts/ecosystem.ts unlist <slug>                remove an approved listing (deletes the row)
//
// Every write prints what it will change and runs only with --yes. Values are written as SQL
// literals with quotes doubled, from a temporary file (never through the shell).

import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Boolean flags take no value; every other --name takes the next argument.
const BOOLEAN_FLAGS = new Set(["all", "yes", "local"]);
const flags = new Set<string>();
const options = new Map<string, string>();
const positional: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (!arg.startsWith("--")) positional.push(arg);
  else if (BOOLEAN_FLAGS.has(arg.slice(2))) flags.add(arg.slice(2));
  else {
    const value = process.argv[++i];
    if (value === undefined) fail(`${arg} needs a value`);
    options.set(arg.slice(2), value);
  }
}
const flag = (name: string) => flags.has(name);
const option = (name: string) => options.get(name);
const [command, first, second] = positional;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const sql = (value: string | null | undefined) => (value === null || value === undefined ? "NULL" : `'${value.replace(/'/g, "''")}'`);
const now = () => Math.floor(Date.now() / 1000);
const VERIFIED = ["partner-key", "onchain", "paid-scans"];
const USES = ["mcp", "sdk", "x402", "address", "partner-key", "tasks"];
const CATEGORIES = ["agent", "app", "tool", "protocol"];

function checkId(id: string | undefined): string {
  if (!id || !/^[0-9a-f]{16}$/.test(id)) fail("give the request id (16 hex characters), from `list`");
  return id;
}
function checkSlug(slug: string | undefined): string {
  if (!slug || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 40) fail("slug: lower-case letters, digits and single dashes, up to 40 characters");
  return slug;
}
function checkVerified(value: string | undefined): string | null {
  if (value === undefined || value === "none") return null;
  if (!VERIFIED.includes(value)) fail(`verified must be one of: ${VERIFIED.join(", ")}, none`);
  return value;
}

/** Runs SQL through wrangler (from a temp file) and returns the rows of the last statement. */
// Reads go through --command: with --remote, wrangler 4 runs --file as an import and answers with
// run stats only ("Total queries executed"...), never the selected rows. The command is passed to
// the shell inside double quotes, so a read may only hold characters that are safe there; every
// value in our reads is a checked id or slug (checkId/checkSlug), so this never trips in practice.
const SAFE_READ = /^SELECT [\w\s,.*='()<>-]+;$/;

function d1Read<T>(statement: string): T[] {
  if (!SAFE_READ.test(statement)) fail(`refusing to run a read with unexpected characters: ${statement}`);
  const where = flag("local") ? "--local" : "--remote";
  const out = execSync(`npx wrangler@4 d1 execute enclaus-db ${where} --json --command "${statement}"`, {
    cwd: new URL("../web/", import.meta.url),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const parsed = JSON.parse(out.slice(out.indexOf("["))) as { results?: T[] }[];
  return parsed.at(-1)?.results ?? [];
}

// Writes go through --file, so values (escaped as SQL by sql()) never pass through the shell.
function d1<T>(statements: string): T[] {
  const dir = mkdtempSync(join(tmpdir(), "enclaus-eco-"));
  const file = join(dir, "query.sql");
  writeFileSync(file, statements);
  try {
    const where = flag("local") ? "--local" : "--remote";
    // One fixed command string: the only variable part is the temp file path (no quotes in it).
    const out = execSync(`npx wrangler@4 d1 execute enclaus-db ${where} --json --file "${file}"`, {
      cwd: new URL("../web/", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    const parsed = JSON.parse(out.slice(out.indexOf("["))) as { results?: T[] }[];
    return parsed.at(-1)?.results ?? [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function confirmWrite(summary: string, statement: string): void {
  console.log(summary);
  if (!flag("yes")) {
    console.log("Dry run. Add --yes to write it.");
    process.exit(0);
  }
  d1(statement);
  console.log("Done.");
}

interface Row {
  id: string;
  slug: string | null;
  name: string;
  website: string;
  x_handle: string | null;
  contact: string | null;
  category: string;
  uses: string;
  evidence: string;
  description: string;
  submitter: string;
  status: string;
  verified: string | null;
  logo: string | null;
  owner_note: string | null;
  created_at: number;
  decided_at: number | null;
}

const date = (seconds: number | null) => (seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "–");

function findRequest(id: string): Row {
  const [row] = d1Read<Row>(`SELECT * FROM ecosystem_requests WHERE id = ${sql(id)};`);
  if (!row) fail(`no request ${id}`);
  return row;
}
function findListing(slug: string): Row {
  const [row] = d1Read<Row>(`SELECT * FROM ecosystem_requests WHERE slug = ${sql(slug)} AND status = 'approved';`);
  if (!row) fail(`no approved listing ${slug}`);
  return row;
}

switch (command) {
  case "list": {
    const rows = d1Read<Row>(`SELECT id, slug, name, category, website, status, created_at FROM ecosystem_requests ${flag("all") ? "" : "WHERE status = 'pending'"} ORDER BY created_at;`);
    if (rows.length === 0) console.log(flag("all") ? "No requests." : "No pending requests.");
    for (const row of rows) console.log(`${row.id}  ${row.status.padEnd(8)}  ${date(row.created_at)}  ${row.name} (${row.category})  ${row.website}${row.slug ? `  slug=${row.slug}` : ""}`);
    break;
  }
  case "show": {
    const row = findRequest(checkId(first));
    for (const [key, value] of Object.entries(row)) console.log(`${key.padEnd(12)} ${key.endsWith("_at") ? date(value as number) : value ?? "–"}`);
    break;
  }
  case "approve": {
    const id = checkId(first);
    const slug = checkSlug(option("slug"));
    const verified = checkVerified(option("verified"));
    const row = findRequest(id);
    if (row.status !== "pending") fail(`request is ${row.status}, not pending`);
    confirmWrite(
      `Approve "${row.name}" as /ecosystem#${slug}${verified ? `, verified use: ${verified}` : ", no badge"}. It shows on the live page at once.`,
      `UPDATE ecosystem_requests SET status = 'approved', slug = ${sql(slug)}, verified = ${sql(verified)}, owner_note = ${sql(option("note") ?? row.owner_note)}, decided_at = ${now()} WHERE id = ${sql(id)} AND status = 'pending';`,
    );
    break;
  }
  case "reject": {
    const id = checkId(first);
    const row = findRequest(id);
    if (row.status !== "pending") fail(`request is ${row.status}, not pending`);
    confirmWrite(
      `Reject "${row.name}". It is deleted 30 days from now.`,
      `UPDATE ecosystem_requests SET status = 'rejected', owner_note = ${sql(option("note") ?? row.owner_note)}, decided_at = ${now()} WHERE id = ${sql(id)} AND status = 'pending';`,
    );
    break;
  }
  case "add": {
    const slug = checkSlug(option("slug"));
    const name = option("name");
    const website = option("website");
    const category = option("category");
    const uses = (option("uses") ?? "").split(",").filter(Boolean);
    const description = option("description");
    const xHandle = option("x")?.replace(/^@/, "") ?? null;
    const verified = checkVerified(option("verified"));
    if (!name || name.length < 2 || name.length > 60) fail("--name: 2 to 60 characters");
    if (!website || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(website)) fail("--website: a full https:// address");
    if (!category || !CATEGORIES.includes(category)) fail(`--category: ${CATEGORIES.join(", ")}`);
    if (uses.length === 0 || uses.some((use) => !USES.includes(use))) fail(`--uses: comma list of ${USES.join(", ")}`);
    if (!description || description.length < 20 || description.length > 280 || /[<>]/.test(description)) fail("--description: 20 to 280 characters, no < or >");
    if (xHandle !== null && !/^[A-Za-z0-9_]{1,15}$/.test(xHandle)) fail("--x: 1 to 15 letters, digits or _");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const at = now();
    confirmWrite(
      `Add "${name}" (${category}) as /ecosystem#${slug}, uses ${uses.join(", ")}${verified ? `, verified use: ${verified}` : ", no badge"}. It shows on the live page at once.`,
      `INSERT INTO ecosystem_requests (id, slug, name, website, x_handle, category, uses, evidence, description, submitter, status, verified, owner_note, created_at, decided_at)
       VALUES (${sql(id)}, ${sql(slug)}, ${sql(name)}, ${sql(website)}, ${sql(xHandle)}, ${sql(category)}, ${sql(JSON.stringify(uses))}, 'added by the owner', ${sql(description)}, 'owner', 'approved', ${sql(verified)}, ${sql(option("note") ?? null)}, ${at}, ${at});`,
    );
    break;
  }
  case "verified": {
    const slug = checkSlug(first);
    const verified = checkVerified(second ?? fail("give a source or none"));
    findListing(slug);
    confirmWrite(`Set ${slug}'s badge to ${verified ?? "none"}.`, `UPDATE ecosystem_requests SET verified = ${sql(verified)} WHERE slug = ${sql(slug)};`);
    break;
  }
  case "logo": {
    const slug = checkSlug(first);
    const file = second ?? fail("give the file name in web/public/ecosystem/, or none");
    if (file !== "none" && !/^[a-z0-9-]+\.(png|jpg|webp|svg)$/.test(file)) fail("file: e.g. auspex.png (png, jpg, webp or svg)");
    findListing(slug);
    const path = file === "none" ? null : `/ecosystem/${file}`;
    confirmWrite(`Set ${slug}'s logo to ${path ?? "the monogram"}. Deploy the file first, or the page shows a broken image.`, `UPDATE ecosystem_requests SET logo = ${sql(path)} WHERE slug = ${sql(slug)};`);
    break;
  }
  case "unlist": {
    const slug = checkSlug(first);
    const row = findListing(slug);
    confirmWrite(`Remove "${row.name}" from the ecosystem page and delete its row.`, `DELETE FROM ecosystem_requests WHERE slug = ${sql(slug)} AND status = 'approved';`);
    break;
  }
  default:
    fail("commands: list, show, approve, reject, add, verified, logo, unlist (see the top of scripts/ecosystem.ts)");
}

// Ecosystem listing requests (lib/ecosystem.ts) on a SQLite copy of the schema.
import { migratedDatabase } from "./migrated-db.ts";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../lib/db.ts";
import { LimitError } from "../lib/limits.ts";
import { ECOSYSTEM_LIMITS, EcosystemInputError, approvedEntries, parseEcosystemInput, pruneRejectedRequests, submitEcosystemRequest } from "../lib/ecosystem.ts";

function d1(sqlite: DatabaseSync): Db {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values.map((v) => (v === undefined ? null : v));
          return statement;
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...(params as never[])) as T) ?? null;
        },
        async all<T>() {
          return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] };
        },
        async run() {
          return { meta: { changes: Number(sqlite.prepare(sql).run(...(params as never[])).changes) } };
        },
      };
      return statement;
    },
  } as Db;
}

const wallet = "0xAbCd000000000000000000000000000000000001";
const good = {
  name: "  Example   Agent ",
  website: "https://example.com/",
  xHandle: "@example_agent",
  contact: "ops@example.com",
  category: "agent",
  uses: ["sdk", "mcp"],
  evidence: "https://github.com/example/agent/pull/1",
  description: "Checks a contract with Enclaus before it approves a token.",
};

let sqlite: DatabaseSync;
let db: Db;
beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
});

describe("parseEcosystemInput", () => {
  it("cleans a good request", () => {
    expect(parseEcosystemInput(good)).toEqual({
      name: "Example Agent",
      website: "https://example.com",
      xHandle: "example_agent",
      contact: "ops@example.com",
      category: "agent",
      uses: ["mcp", "sdk"],
      evidence: "https://github.com/example/agent/pull/1",
      description: "Checks a contract with Enclaus before it approves a token.",
    });
  });

  it("treats empty optional fields as absent", () => {
    const input = parseEcosystemInput({ ...good, xHandle: "", contact: "  " });
    expect(input.xHandle).toBeNull();
    expect(input.contact).toBeNull();
  });

  it.each([
    [{ name: "A" }, "project name"],
    [{ website: "http://example.com" }, "https://"],
    [{ website: "javascript:alert(1)" }, "website"],
    [{ website: "https://user:pw@example.com" }, "https://"],
    [{ xHandle: "@has space" }, "X handle"],
    [{ xHandle: "@a_handle_that_is_too_long" }, "X handle"],
    [{ category: "dao" }, "category"],
    [{ uses: [] }, "at least one"],
    [{ uses: ["sdk", "partner-key"] }, "unknown use"],
    [{ uses: "sdk" }, "at least one"],
    [{ description: "too short" }, "description"],
    [{ description: "<script>alert(1)</script> and some more text" }, "< or >"],
    [{ evidence: undefined }, "evidence"],
  ])("refuses %j", (patch, message) => {
    expect(() => parseEcosystemInput({ ...good, ...patch })).toThrow(EcosystemInputError);
    expect(() => parseEcosystemInput({ ...good, ...patch })).toThrow(message);
  });
});

describe("requests and the public list", () => {
  it("stores a pending request that the public list does not show", async () => {
    const id = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    const row = sqlite.prepare("SELECT status, submitter, contact FROM ecosystem_requests WHERE id = ?").get(id) as Record<string, string>;
    expect(row).toEqual({ status: "pending", submitter: wallet.toLowerCase(), contact: "ops@example.com" });
    expect(await approvedEntries(db)).toEqual([]);
  });

  it("shows approved rows with public fields only, newest first", async () => {
    const a = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    const b = await submitEcosystemRequest(db, wallet, parseEcosystemInput({ ...good, name: "Second" }), 1_000_001);
    sqlite.prepare("UPDATE ecosystem_requests SET status = 'approved', slug = 'example-agent', verified = 'partner-key', owner_note = 'secret', decided_at = 10 WHERE id = ?").run(a);
    sqlite.prepare("UPDATE ecosystem_requests SET status = 'approved', slug = 'second', logo = '/ecosystem/second.png', decided_at = 20 WHERE id = ?").run(b);
    const entries = await approvedEntries(db);
    expect(entries.map((entry) => entry.slug)).toEqual(["second", "example-agent"]);
    expect(entries[1]).toEqual({
      slug: "example-agent",
      name: "Example Agent",
      website: "https://example.com",
      xHandle: "example_agent",
      category: "agent",
      uses: ["mcp", "sdk"],
      description: "Checks a contract with Enclaus before it approves a token.",
      verified: "partner-key",
      logo: null,
      listedAt: 10,
    });
    expect(entries[0].logo).toBe("/ecosystem/second.png");
    const text = JSON.stringify(entries);
    for (const secret of ["ops@example.com", "secret", wallet.toLowerCase(), "github.com/example/agent/pull"]) expect(text).not.toContain(secret);
  });

  it("drops a logo path outside /ecosystem/", async () => {
    const id = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    sqlite.prepare("UPDATE ecosystem_requests SET status = 'approved', slug = 'x', logo = 'https://evil.example/x.png', decided_at = 1 WHERE id = ?").run(id);
    expect((await approvedEntries(db))[0].logo).toBeNull();
  });

  it("allows 3 requests per wallet per day", async () => {
    for (let i = 0; i < ECOSYSTEM_LIMITS.requestsPerWalletPerDay; i++) await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000 + i);
    await expect(submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_100)).rejects.toThrow(LimitError);
    await expect(submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000 + 86_401)).resolves.toMatch(/^[0-9a-f]{16}$/);
  });

  it("stops at 50 pending requests in total", async () => {
    for (let i = 0; i < ECOSYSTEM_LIMITS.pendingMax; i++) {
      await submitEcosystemRequest(db, `0x${String(i).padStart(40, "0")}`, parseEcosystemInput(good), 1_000_000);
    }
    await expect(submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000)).rejects.toThrow("queue is full");
  });

  it("deletes rejected requests 30 days after the decision", async () => {
    const old = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    const fresh = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    const kept = await submitEcosystemRequest(db, wallet, parseEcosystemInput(good), 1_000_000);
    const now = 10_000_000;
    sqlite.prepare("UPDATE ecosystem_requests SET status = 'rejected', decided_at = ? WHERE id = ?").run(now - 31 * 86_400, old);
    sqlite.prepare("UPDATE ecosystem_requests SET status = 'rejected', decided_at = ? WHERE id = ?").run(now - 29 * 86_400, fresh);
    expect(await pruneRejectedRequests(db, now)).toBe("removed 1 rejected");
    const ids = (sqlite.prepare("SELECT id FROM ecosystem_requests").all() as { id: string }[]).map((row) => row.id).sort();
    expect(ids).toEqual([fresh, kept].sort());
    expect(await pruneRejectedRequests(db, now)).toBe("nothing to do");
  });
});

describe("ecosystem card HTML", async () => {
  const { ecosystemCardHtml, ecosystemPageHtml } = await import("../lib/ecosystem-html.ts");
  const entry = {
    slug: "x-agent",
    name: `Evil "Agent" & co`,
    website: "https://example.com/a?b=1&c=\"2\"",
    xHandle: "evil_agent",
    category: "agent" as const,
    uses: ["mcp" as const, "partner-key" as const],
    description: "Text with ' quotes and & ampersands, written by the requester.",
    verified: "partner-key" as const,
    logo: null,
    listedAt: 1,
  };

  it("escapes every submitted text", () => {
    const html = ecosystemCardHtml(entry);
    expect(html).toContain("Evil &quot;Agent&quot; &amp; co");
    expect(html).toContain('href="https://example.com/a?b=1&amp;c=&quot;2&quot;"');
    expect(html).toContain("Text with &#39; quotes and &amp; ampersands");
    expect(html).not.toMatch(/"Agent"|&c=/);
    expect(html).toContain("Verified use: partner key");
    expect(html).toContain('<span class="eco-logo" aria-hidden="true">E</span>');
    expect(html).toContain('rel="noopener noreferrer nofollow ugc"');
  });

  it("shows the empty state with no entries, and $ patterns stay literal", () => {
    expect(ecosystemPageHtml("<a><!--eco-list--></a>", "<p>empty</p>", [])).toBe("<a><p>empty</p></a>");
    const html = ecosystemPageHtml("<!--eco-list-->", "", [{ ...entry, description: "costs $& and $1 for twenty characters" }]);
    expect(html).toContain("costs $&amp; and $1");
  });
});

// One-off: scans the newest verified Robinhood Chain contracts on Sourcify with Kestrel, locally.
// Same path as the public "scan by address" (scan-api/src/service.ts, GET /v1/scan-address/<address>),
// run in-process with no quota and no payment, so it costs $0 (forge + anvil on this machine).
//
// Sourcify's API is meant for single lookups, not bulk collection (it answers 429 when pushed), so
// this script is deliberately slow: one Sourcify request at a time, at least SOURCIFY_GAP_MS apart,
// and a 65 s pause on every 429. Blockscout is not used.
//
// Results are PRIVATE: written to scan-api/.data/ (gitignored, never exported). A working exploit
// against a live contract is never published; it goes to the deployer first.
//
//   node scripts/scan-sourcify-batch.ts [--limit 100]
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Address } from "viem";
import { searchExploit } from "../packages/kestrel/src/index.ts";
import { lookupAddressSource } from "../scan-api/src/address-lookup.ts";
import { openFreeQuota } from "../scan-api/src/free-quota.ts";
import { createScanService } from "../scan-api/src/service.ts";
import { type PriceConfig, USDG, USDG_DOMAIN } from "../scan-api/src/x402.ts";

const flag = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const limit = Number(flag("--limit") ?? 100); // how many contracts to scan
const skip = Number(flag("--skip") ?? 0); // how many of the newest to pass over first (already scanned)
const SOURCIFY_GAP_MS = 4_000;
const RETRY_AFTER_429_MS = 65_000;

const day = new Date().toISOString().slice(0, 10);
const outDir = path.resolve(`scan-api/.data/sourcify-batch-${day}`);
mkdirSync(path.join(outDir, "exploits"), { recursive: true });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** fetch for sourcify.dev only: one request at a time, spaced out, waiting out 429s (up to 4 tries). */
let lastSourcifyRequest = 0;
let sourcifyRequests = 0;
async function politeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const wait = lastSourcifyRequest + SOURCIFY_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastSourcifyRequest = Date.now();
    sourcifyRequests++;
    const response = await fetch(input, init);
    if (response.status !== 429 || attempt >= 4) return response;
    console.log(`  sourcify 429, waiting ${RETRY_AFTER_429_MS / 1000} s (try ${attempt})`);
    await sleep(RETRY_AFTER_429_MS);
  }
}

// 1. Verified contracts on chain 4663, newest first. Page through 200 at a time (afterMatchId), drop the
//    first `skip`, keep `limit` unique addresses. Each page is one paced Sourcify request.
interface Listed { address: string; verifiedAt: string; matchId: string }
const seen = new Set<string>();
const contracts: { address: string; verifiedAt: string }[] = [];
let after = "";
let dropped = 0;
while (contracts.length < limit) {
  const url = `https://sourcify.dev/server/v2/contracts/4663?limit=200&sort=desc${after ? `&afterMatchId=${after}` : ""}`;
  const listResponse = await politeFetch(url);
  if (!listResponse.ok) throw new Error(`Sourcify listing answered ${listResponse.status}`);
  const page = ((await listResponse.json()) as { results: Listed[] }).results;
  if (page.length === 0) break;
  for (const entry of page) {
    const key = entry.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (dropped < skip) { dropped++; continue; }
    if (contracts.length < limit) contracts.push({ address: entry.address, verifiedAt: entry.verifiedAt });
  }
  after = page.at(-1)!.matchId;
  if (page.length < 200) break;
}
writeFileSync(path.join(outDir, "list.json"), JSON.stringify(contracts, null, 2));
console.log(`${contracts.length} contracts to scan (skipped ${dropped} newest), newest ${contracts[0]?.verifiedAt}, oldest ${contracts.at(-1)?.verifiedAt}`);

// 2. The scan service in-process: no payments, no caps (counters in a throwaway file).
const price: PriceConfig = { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa", asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const quotaFile = path.join(outDir, "quota.sqlite");
const server = createScanService({
  price,
  publicUrl: "http://127.0.0.1",
  relayer: "0x00000000000000000000000000000000000000cc",
  search: searchExploit,
  settle: async () => { throw new Error("no payments in a batch run"); },
  addressScans: {
    perIp: openFreeQuota(quotaFile, 100_000),
    total: openFreeQuota(quotaFile.replace(/\.sqlite$/, "-total.sqlite"), 100_000),
    // Sourcify only, paced; no Blockscout key.
    lookup: (address) => lookupAddressSource(address, politeFetch as typeof fetch, undefined),
  },
  concurrent: 1,
  maxWaiting: 2,
  log: () => {},
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// 3. One at a time.
interface Row { address: string; verifiedAt: string; status: number; outcome: string; name?: string; compiler?: string; found?: boolean; tried?: number; ms: number; note?: string }
const rows: Row[] = [];
for (const [index, { address, verifiedAt }] of contracts.entries()) {
  const started = Date.now();
  let row: Row;
  try {
    const response = await fetch(`${base}/v1/scan-address/${address}`, { signal: AbortSignal.timeout(10 * 60_000) });
    const body = (await response.json()) as Record<string, unknown>;
    if (response.ok) {
      const found = body.found === true;
      const tried = Number(body.tried ?? 0);
      row = { address, verifiedAt, status: 200, outcome: found ? "EXPLOIT FOUND" : tried === 0 ? "not set up" : "none worked", name: String(body.contractName), compiler: String(body.compiler), found, tried, ms: Date.now() - started, note: found || tried === 0 ? String(body.summary ?? "").slice(0, 400) : undefined };
      if (found) writeFileSync(path.join(outDir, "exploits", `${address}.json`), JSON.stringify(body, null, 2));
    } else {
      const kind = String(body.kind ?? "");
      const outcome = kind === "multi-file" ? "multi-file" : kind === "not-verified" ? "not scannable" : response.status === 400 ? "compile failed" : `error ${response.status}`;
      row = { address, verifiedAt, status: response.status, outcome, ms: Date.now() - started, note: String(body.error ?? "").slice(0, 300) };
    }
  } catch (error) {
    row = { address, verifiedAt, status: 0, outcome: "error", ms: Date.now() - started, note: (error as Error).message.slice(0, 300) };
  }
  rows.push(row);
  console.log(`[${index + 1}/${contracts.length}] ${address} ${row.outcome}${row.name ? ` ${row.name}` : ""}${row.tried ? ` tried=${row.tried}` : ""} ${Math.round(row.ms / 1000)} s`);
  writeFileSync(path.join(outDir, "results.json"), JSON.stringify(rows, null, 2)); // after every contract, so a stop loses nothing
}
server.close();

// 4. Totals.
const count = (outcome: string) => rows.filter((row) => row.outcome === outcome).length;
const totals = ["none worked", "EXPLOIT FOUND", "not set up", "multi-file", "not scannable", "compile failed"].map((outcome) => `${outcome}: ${count(outcome)}`);
const other = rows.filter((row) => row.outcome.startsWith("error")).length;
console.log(`\nDone. ${rows.length} contracts. ${totals.join(", ")}, errors: ${other}. Sourcify requests: ${sourcifyRequests}. Results in ${outDir}`);

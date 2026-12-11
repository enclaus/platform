// Retry only the rows of a sourcify-batch run that failed to fetch (outcome "error …", e.g. a 503
// "could not reach the verified-source lookup service" when Sourcify was rate-limited). Same in-process
// scan path as scan-sourcify-batch.ts, $0, no payments. Writes results-retry.json and a merged
// results-complete.json in the same folder, leaving the original results.json untouched.
//
//   node scripts/scan-retry-errors.ts scan-api/.data/sourcify-batch-YYYY-MM-DD
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { searchExploit } from "../packages/kestrel/src/index.ts";
import { lookupAddressSource } from "../scan-api/src/address-lookup.ts";
import { openFreeQuota } from "../scan-api/src/free-quota.ts";
import { createScanService } from "../scan-api/src/service.ts";
import { type PriceConfig, USDG, USDG_DOMAIN } from "../scan-api/src/x402.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/scan-retry-errors.ts <batch folder>");
const outDir = path.resolve(dir);

interface Row { address: string; verifiedAt: string; status: number; outcome: string; name?: string; compiler?: string; found?: boolean; tried?: number; ms: number; note?: string }
const original: Row[] = JSON.parse(readFileSync(path.join(outDir, "results.json"), "utf8"));
const toRetry = original.filter((row) => row.outcome.startsWith("error"));
console.log(`${original.length} rows, retrying ${toRetry.length} that failed to fetch`);
if (toRetry.length === 0) process.exit(0);

const SOURCIFY_GAP_MS = 4_000;
const RETRY_AFTER_429_MS = 65_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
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

const price: PriceConfig = { amount: 100_000n, payTo: "0x00000000000000000000000000000000000000aa", asset: USDG, domain: USDG_DOMAIN, maxTimeoutSeconds: 120 };
const quotaFile = path.join(outDir, "quota-retry.sqlite");
const server = createScanService({
  price,
  publicUrl: "http://127.0.0.1",
  relayer: "0x00000000000000000000000000000000000000cc",
  search: searchExploit,
  settle: async () => { throw new Error("no payments in a batch run"); },
  addressScans: {
    perIp: openFreeQuota(quotaFile, 100_000),
    total: openFreeQuota(quotaFile.replace(/\.sqlite$/, "-total.sqlite"), 100_000),
    lookup: (address) => lookupAddressSource(address, politeFetch as typeof fetch, undefined),
  },
  concurrent: 1,
  maxWaiting: 2,
  log: () => {},
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const retried: Row[] = [];
for (const [index, { address, verifiedAt }] of toRetry.entries()) {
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
  retried.push(row);
  console.log(`[${index + 1}/${toRetry.length}] ${address} ${row.outcome}${row.name ? ` ${row.name}` : ""}${row.tried ? ` tried=${row.tried}` : ""} ${Math.round(row.ms / 1000)} s`);
  writeFileSync(path.join(outDir, "results-retry.json"), JSON.stringify(retried, null, 2));
}
server.close();

// Merge: original rows, with each retried address replaced by its new row.
const byAddress = new Map(retried.map((row) => [row.address.toLowerCase(), row]));
const complete = original.map((row) => byAddress.get(row.address.toLowerCase()) ?? row);
writeFileSync(path.join(outDir, "results-complete.json"), JSON.stringify(complete, null, 2));

const count = (rows: Row[], outcome: string) => rows.filter((row) => row.outcome === outcome).length;
const errs = (rows: Row[]) => rows.filter((row) => row.outcome.startsWith("error")).length;
const outcomes = ["none worked", "EXPLOIT FOUND", "not set up", "multi-file", "not scannable", "compile failed"];
console.log(`\nretry done. ${retried.length} retried, ${errs(retried)} still failed. Sourcify requests: ${sourcifyRequests}.`);
console.log(`complete (${complete.length}): ${outcomes.map((o) => `${o}: ${count(complete, o)}`).join(", ")}, still-not-fetched: ${errs(complete)}`);

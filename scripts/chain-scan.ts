// Kestrel's scan by address across live Robinhood Chain contracts. The bar: docs/plan-chain-scan.md.
//   node scripts/chain-scan.ts [--top 50] [--balance 0] [--budget 180 | --deadline 45] [--out docs/chain-scan-results.md]
//   --deadline: one limit for the whole contract from lookup to search, with the same margin as
//   GET /v1/scan-address (min(8 s, a quarter)), so the result matches what a live scan by address gets.
//
// Lists verified contracts from Blockscout's PRO API (sorted by transactions, optionally also by ETH
// balance), keeps one contract per family (name + compiler), then runs the same path as
// GET /v1/scan-address: source lookup, flatten, prepareScan with no condition, searchExploit.
// Everything runs on a fresh local chain from the source; nothing is sent to Robinhood Chain.
// $0 for models. Blockscout requests: one per list page, plus one per family Sourcify does not have.
// The key is read from .blockscout-api-key (or SCAN_BLOCKSCOUT_API_KEY) and never printed.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flattenSources, removeWorkdir } from "../packages/runner/src/index.ts";
import { asProxyImplementation, prepareScan, searchExploit } from "../packages/kestrel/src/index.ts";
import { lookupAddressSource } from "../scan-api/src/address-lookup.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name: string) => (process.argv.indexOf(name) > 0 ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const top = Number(flag("--top") ?? 50);
const byBalance = Number(flag("--balance") ?? 0);
const budgetMs = Number(flag("--budget") ?? 180) * 1000;
const deadlineMs = flag("--deadline") ? Number(flag("--deadline")) * 1000 : undefined;
const limitLabel = deadlineMs ? `--deadline ${deadlineMs / 1000}` : `--budget ${budgetMs / 1000}`;
const outFile = path.resolve(ROOT, flag("--out") ?? "docs/chain-scan-results.md");
const MAX_LIST_PAGES = 12;

const keyFile = path.join(ROOT, ".blockscout-api-key");
const key = (process.env.SCAN_BLOCKSCOUT_API_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")).trim();
if (!key) throw new Error("no Blockscout key: set SCAN_BLOCKSCOUT_API_KEY or create .blockscout-api-key");

interface Listed { address: string; name: string; compiler: string; language: string; txs: number; balanceEth: number }
let blockscoutRequests = 0;

async function list(sort: "transactions_count" | "balance", want: number): Promise<Listed[]> {
  const out: Listed[] = [];
  let params = "";
  for (let page = 0; page < MAX_LIST_PAGES && out.length < want; page++) {
    blockscoutRequests++;
    const response = await fetch(`https://api.blockscout.com/4663/api/v2/smart-contracts?sort=${sort}&order=desc${params}&apikey=${encodeURIComponent(key)}`, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`Blockscout list answered ${response.status}`);
    const body = (await response.json()) as { items: Record<string, any>[]; next_page_params?: Record<string, unknown> | null };
    for (const item of body.items) {
      out.push({
        address: item.address?.hash,
        name: item.address?.name ?? "?",
        compiler: item.compiler_version ?? "?",
        language: item.language ?? "?",
        txs: Number(item.transactions_count ?? 0),
        balanceEth: Number(item.coin_balance ?? 0) / 1e18,
      });
    }
    if (!body.next_page_params) break;
    params = Object.entries(body.next_page_params).map(([k, v]) => `&${k}=${encodeURIComponent(String(v))}`).join("");
  }
  return out.slice(0, want);
}

interface Row extends Listed { family: number; outcome: "hit" | "none found" | "could not check" | "not scanned"; stage: string; tried: number; seconds: number; note: string }

const listed = [...(await list("transactions_count", top)), ...(byBalance ? await list("balance", byBalance) : [])];
const families = new Map<string, Listed[]>();
for (const contract of listed) {
  const id = `${contract.name}|${contract.compiler}`;
  families.set(id, [...(families.get(id) ?? []), contract]);
}
console.log(`${listed.length} listed, ${families.size} families`);

const rows: Row[] = [];
for (const members of families.values()) {
  const contract = members[0];
  const row: Row = { ...contract, family: members.length, outcome: "could not check", stage: "", tried: 0, seconds: 0, note: "" };
  const started = Date.now();
  try {
    if (contract.language !== "solidity") {
      Object.assign(row, { outcome: "not scanned", stage: "language", note: contract.language });
    } else {
      // Sourcify first (free); lookupAddressSource only asks Blockscout when Sourcify has nothing.
      const looked = await lookupAddressSource(contract.address, async (url, init) => {
        if (String(url).includes("blockscout")) blockscoutRequests++;
        return fetch(url, init);
      }, key);
      let source = looked.source;
      if (source === undefined) {
        row.stage = "flatten";
        const flat = await flattenSources(looked.files!, looked.mainPath!, looked.remappings);
        await removeWorkdir(flat.workdir);
        if (!flat.ok) throw new Error(flat.message);
        source = flat.source;
      }
      // A proxy is scanned through its implementation, as GET /v1/scan-address does.
      if (looked.proxy) {
        source = asProxyImplementation(source).source;
        row.note = `proxy -> ${looked.name} ${looked.address}; `;
      }
      row.stage = "prepare";
      const prepared = await prepareScan({ source, condition: null, targetName: looked.name });
      row.stage = "search";
      // Like the scan API: when a setup reverts, the next fallback setup is tried, sharing one budget.
      // With --deadline the clock started at lookup, as on the live route; else the search gets budgetMs.
      const until = deadlineMs ? started + deadlineMs - Math.min(8_000, Math.floor(deadlineMs / 4)) : Date.now() + budgetMs;
      if (until <= Date.now()) throw new Error("deadline reached before the search (live answer: 504 timeout)");
      let result: Awaited<ReturnType<typeof searchExploit>> | undefined;
      let setupError: unknown;
      for (const attempt of [prepared, ...(prepared.fallbacks ?? [])]) {
        const left = until - Date.now();
        if (left <= 0) break;
        try {
          result = await searchExploit({ source: attempt.source, scenarioEth: attempt.scenarioEth, condition: attempt.conditions[0], conditions: attempt.conditions, guessed: attempt.guessed, maxCandidates: 40, timeBudgetMs: left });
          if (attempt !== prepared) row.note += `fallback: ${attempt.notes[0]?.slice(0, 60)}; `;
          break;
        } catch (error) {
          setupError = error;
        }
      }
      if (!result) throw setupError ?? new Error("time budget used up before a setup deployed");
      row.tried = result.tried;
      const via = row.note;
      if (result.found) Object.assign(row, { outcome: "hit", stage: "", note: `${via}${JSON.stringify(result.condition)} via ${result.profile}` });
      else if (result.tried === 0) Object.assign(row, { outcome: "could not check", note: via + (result.reason ?? "") });
      else Object.assign(row, { outcome: "none found", stage: "", note: via + (result.reason ?? "") });
    }
  } catch (error) {
    row.note += (error as Error).message.replace(/\s+/g, " ").slice(0, 160);
    if (!row.stage) row.stage = "lookup";
  }
  row.seconds = (Date.now() - started) / 1000;
  // A candidate already running finishes past the deadline; the live route has answered 504 by then.
  if (deadlineMs && row.seconds * 1000 > deadlineMs && row.outcome === "none found") {
    Object.assign(row, { outcome: "could not check", stage: "search", note: `${row.note}; past the ${deadlineMs / 1000} s deadline (live answer: 504 timeout)` });
  }
  rows.push(row);
  console.log(`${row.outcome.padEnd(15)} ${row.name.slice(0, 32).padEnd(32)} ${row.stage.padEnd(8)} ${row.tried} tries ${row.seconds.toFixed(0)} s  ${row.note.slice(0, 90)}`);
}

const scanned = rows.filter((r) => r.outcome !== "not scanned");
const full = scanned.filter((r) => r.outcome === "hit" || r.outcome === "none found");
const hits = rows.filter((r) => r.outcome === "hit");
const timedOut = full.filter((r) => r.note.includes("time budget used up"));
const stages = new Map<string, number>();
for (const r of scanned.filter((r) => r.outcome === "could not check")) stages.set(r.stage, (stages.get(r.stage) ?? 0) + 1);
const date = new Date().toISOString().slice(0, 10);
const cell = (text: string) => text.replace(/\|/g, "\\|");

writeFileSync(outFile, `# Kestrel across live Robinhood Chain contracts (${date})

Generated by \`node scripts/chain-scan.ts --top ${top}${byBalance ? ` --balance ${byBalance}` : ""} ${limitLabel}\`. Bar: \`docs/plan-chain-scan.md\`.
INTERNAL: hits are unverified until read by hand and are never published before the contract's team is told.

- Listed: ${listed.length} (top ${top} by transactions${byBalance ? `, top ${byBalance} by ETH balance` : ""}), ${families.size} families (name + compiler)
- Not Solidity: ${rows.length - scanned.length}
- Full search: ${full.length} of ${scanned.length} (${scanned.length ? Math.round((100 * full.length) / scanned.length) : 0}%), of which ${timedOut.length} stopped at the time limit (partial search)
- Could not check, by stage: ${[...stages].map(([s, n]) => `${s} ${n}`).join(", ") || "none"}
- Hits (unverified): ${hits.length}
- Blockscout requests: ${blockscoutRequests}

| Contract | Address | Compiler | Family | Txs | Outcome | Stage | Tries | Time | Note |
|---|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${cell(r.name)} | ${r.address} | ${r.compiler.slice(0, 8)} | ${r.family} | ${r.txs} | ${r.outcome} | ${r.stage} | ${r.tried} | ${r.seconds.toFixed(0)} s | ${cell(r.note)} |`).join("\n")}
`);
console.log(`\nfull search ${full.length}/${scanned.length}, hits ${hits.length}, Blockscout requests ${blockscoutRequests} -> ${path.relative(ROOT, outFile)}`);

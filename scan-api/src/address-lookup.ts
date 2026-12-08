// Fetches verified source for a deployed contract from Sourcify, so a scan can be asked for by
// address instead of pasted source. Robinhood Chain only (chain id 4663). No RPC, no API key: Sourcify
// is a free public service that indexes the same chain's verified contracts.
//
// What a scan can take: one file of the owner's own code, plus any OpenZeppelin Contracts files it
// imports (Sourcify stores those as separate files; the scan host has OpenZeppelin v5 installed and
// resolves `@openzeppelin/contracts/...` imports to it). Anything else made of several files is refused
// with a clear reason rather than scanned wrong. A contract written for OpenZeppelin v4 may then fail
// to compile, which the scan reports as "could not be scanned".
//
// Many Robinhood Chain contracts are verified on Blockscout alone. Its public explorer API sits behind a bot
// challenge (never to be bypassed), so those are read through Blockscout's PRO API with our key, when set:
// free plan 100K credits a day, ~20 credits per lookup (2026-12-08).

const SOURCIFY = "https://sourcify.dev/server/v2";
export const ADDRESS_SCAN_CHAIN_ID = 4663;

type LookupErrorKind = "not-verified" | "multi-file" | "fetch-failed";

export class AddressLookupError extends Error {
  /** "not-verified": nothing to scan. "multi-file": verified, but this scanner cannot take it yet. */
  // A plain field, not a constructor parameter property: Node's type stripping cannot run those.
  kind: LookupErrorKind;

  constructor(message: string, kind: LookupErrorKind) {
    super(message);
    this.kind = kind;
  }
}

export interface AddressSource {
  address: string;
  name: string;
  compiler: string;
  source: string;
}

interface SourcifyContract {
  compilation: { name: string; language: string; compilerVersion: string };
  sources: Record<string, { content: string }>;
}

/** A file that belongs to OpenZeppelin Contracts, by its path in the verified file tree. */
export const isOpenZeppelinPath = (path: string) => /(^|\/)@openzeppelin\/contracts\/|(^|\/)openzeppelin-contracts\/contracts\//.test(path);

/** The import paths a Solidity file names (`import "x";`, `import {A} from "x";`, `import * as B from "x";`). */
export function importsOf(source: string): string[] {
  return [...source.matchAll(/^\s*import\s[^;]*?["']([^"']+)["']\s*;/gm)].map((match) => match[1]);
}

/**
 * The one file to scan from a verified file tree, or an AddressLookupError saying why there is none.
 * Exported for tests: pure, no network.
 */
export function pickScannableFile(sources: Record<string, { content: string }>): string {
  const paths = Object.keys(sources);
  const own = paths.filter((path) => !isOpenZeppelinPath(path));
  if (own.length !== 1) {
    throw new AddressLookupError(
      `this contract is verified across ${own.length} files of its own (not counting OpenZeppelin); Kestrel scans one file only for now. If you can flatten it into one file (for example with forge flatten), paste that instead.`,
      "multi-file",
    );
  }
  const source = sources[own[0]].content;
  const outside = importsOf(source).filter((path) => !path.startsWith("@openzeppelin/contracts/"));
  if (outside.length > 0) {
    throw new AddressLookupError(
      `this contract imports files other than @openzeppelin/contracts (for example ${outside[0]}); Kestrel scans one file only for now. If you can flatten it into one file (for example with forge flatten), paste that instead.`,
      "multi-file",
    );
  }
  return source;
}

const BLOCKSCOUT = "https://api.blockscout.com";

interface BlockscoutContract {
  name?: string;
  language?: string;
  compiler_version?: string;
  file_path?: string;
  source_code?: string;
  additional_sources?: { file_path?: string; source_code?: string }[];
}

/** Sourcify first (free, no key). Then, when a key is set (SCAN_BLOCKSCOUT_API_KEY), Blockscout's PRO API:
 *  many contracts on this chain are verified there only. The key is never logged or echoed. */
export async function lookupAddressSource(address: string, fetchImpl: typeof fetch = fetch, blockscoutKey: string | undefined = process.env.SCAN_BLOCKSCOUT_API_KEY): Promise<AddressSource> {
  const fromSourcify = await sourcifySource(address, fetchImpl);
  if (fromSourcify) return fromSourcify;
  const key = blockscoutKey?.trim();
  if (key) {
    const fromBlockscout = await blockscoutSource(address, fetchImpl, key);
    if (fromBlockscout) return fromBlockscout;
    throw new AddressLookupError("this address has no verified source on Sourcify or Blockscout, so there is nothing to scan.", "not-verified");
  }
  throw new AddressLookupError(
    "this address has no verified source on Sourcify. Many Robinhood Chain contracts are verified only on Blockscout, which this scan cannot read yet.",
    "not-verified",
  );
}

async function get(fetchImpl: typeof fetch, url: string, headers: Record<string, string> = {}): Promise<Response> {
  try {
    return await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new AddressLookupError("could not reach the verified-source lookup service; try again shortly", "fetch-failed");
  }
}

/** The contract from Sourcify, or null when Sourcify does not have it. */
async function sourcifySource(address: string, fetchImpl: typeof fetch): Promise<AddressSource | null> {
  const response = await get(fetchImpl, `${SOURCIFY}/contract/${ADDRESS_SCAN_CHAIN_ID}/${address}?fields=sources,compilation`);
  if (response.status === 404) return null;
  if (!response.ok) throw new AddressLookupError(`the verified-source lookup service answered ${response.status}`, "fetch-failed");
  const body = (await response.json().catch(() => null)) as SourcifyContract | null;
  if (!body?.sources || !body.compilation) throw new AddressLookupError("the verified-source lookup service returned nothing usable", "fetch-failed");
  if (body.compilation.language !== "Solidity") throw new AddressLookupError(`this contract is ${body.compilation.language}, which Kestrel does not scan`, "not-verified");
  return { address, name: body.compilation.name, compiler: body.compilation.compilerVersion.split("+")[0], source: pickScannableFile(body.sources) };
}

/** The contract from Blockscout's PRO API, or null when it is not verified there. */
async function blockscoutSource(address: string, fetchImpl: typeof fetch, key: string): Promise<AddressSource | null> {
  // The documented way to pass the key is the apikey query parameter. This URL is never logged or put in an error.
  const response = await get(fetchImpl, `${BLOCKSCOUT}/${ADDRESS_SCAN_CHAIN_ID}/api/v2/smart-contracts/${address}?apikey=${encodeURIComponent(key)}`, { accept: "application/json" });
  if (response.status === 404) return null;
  // Our key's problem (bad key, credits used up), not the visitor's: said plainly, the key never.
  if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429) {
    throw new AddressLookupError(`the Blockscout lookup is unavailable right now (${response.status}); try again later`, "fetch-failed");
  }
  if (!response.ok) throw new AddressLookupError(`the Blockscout lookup answered ${response.status}`, "fetch-failed");
  const body = (await response.json().catch(() => null)) as BlockscoutContract | null;
  if (!body?.source_code) return null; // an address Blockscout knows but has no verified source for
  if ((body.language ?? "solidity").toLowerCase() !== "solidity") throw new AddressLookupError(`this contract is ${body.language}, which Kestrel does not scan`, "not-verified");
  const sources: Record<string, { content: string }> = { [body.file_path || `${body.name ?? "Contract"}.sol`]: { content: body.source_code } };
  for (const extra of body.additional_sources ?? []) {
    if (extra.file_path && typeof extra.source_code === "string") sources[extra.file_path] = { content: extra.source_code };
  }
  return { address, name: body.name ?? "Contract", compiler: (body.compiler_version ?? "").replace(/^v/, "").split("+")[0], source: pickScannableFile(sources) };
}

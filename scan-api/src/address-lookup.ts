// Fetches verified source for a deployed contract from Sourcify, so a scan can be asked for by
// address instead of pasted source. Robinhood Chain only (chain id 4663). No RPC, no API key: Sourcify
// is a free public service that indexes the same chain's verified contracts.
//
// What a scan can take: one own file (plus any OpenZeppelin Contracts files it imports, resolved to the
// host's OpenZeppelin v5) is scanned as-is; a multi-file verified contract has its whole tree (which
// Sourcify/Blockscout store complete) flattened into one self-contained source first, then scanned the
// same way. A tree that cannot be flattened (an import nothing resolves, a size cap) is reported as
// "could not be scanned" with the reason.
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
  /** Set for a single own file (plus OpenZeppelin): the file to scan as-is. */
  source?: string;
  /** Set for a multi-file verified contract: the whole verified tree, flattened before scanning. */
  files?: Record<string, string>;
  /** The file in `files` that defines the main contract (`name`). */
  mainPath?: string;
  /** The verification's import remappings (e.g. @uniswap/v4-core/=...), applied when flattening. */
  remappings?: string[];
  /** The implementations a proxy points at, as Sourcify or Blockscout resolved them (empty for a plain contract). */
  implementations?: { address: string; name?: string }[];
  /** Set when the address asked for is a proxy: this AddressSource is then its implementation's source. */
  proxy?: { address: string; name: string };
}

/** The result of deciding how to scan a verified tree: one file as-is, or the whole tree to flatten. */
export type Scannable = { single: string } | { files: Record<string, string>; mainPath: string; remappings: string[] };

/** The file that defines `contract <name>` (not an import, not only an abstract/interface of that name). */
function findMainPath(sources: Record<string, { content: string }>, name: string): string {
  const defines = (content: string, abstractOk: boolean) =>
    new RegExp(`(^|\\n)\\s*${abstractOk ? "(abstract\\s+)?" : ""}contract\\s+${name.replace(/[^\w]/g, "")}\\b`).test(content);
  const paths = Object.keys(sources);
  return (
    paths.find((pth) => defines(sources[pth].content, false)) ??
    paths.find((pth) => defines(sources[pth].content, true)) ??
    paths.find((pth) => pth.endsWith(`/${name}.sol`) || pth === `${name}.sol`) ??
    paths.filter((pth) => !isOpenZeppelinPath(pth))[0] ??
    paths[0]
  );
}

/** Decide how to scan a verified tree: one own file (plus OpenZeppelin) as-is, or the whole tree flattened. */
export function scannable(sources: Record<string, { content: string }>, name: string, remappings: string[] = []): Scannable {
  try {
    return { single: pickScannableFile(sources) };
  } catch (error) {
    // A tree of several own files, or one that imports more than OpenZeppelin, is flattened and scanned.
    if (error instanceof AddressLookupError && error.kind === "multi-file") {
      return { files: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, v.content])), mainPath: findMainPath(sources, name), remappings };
    }
    throw error;
  }
}

interface SourcifyContract {
  proxyResolution?: { isProxy?: boolean; implementations?: { address?: string; name?: string }[] } | null;
  compilation: { name: string; language: string; compilerVersion: string; compilerSettings?: { remappings?: string[] } };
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

/** The source/files fields of an AddressSource, from scannable(). */
function scannedFields(sources: Record<string, { content: string }>, name: string, remappings: string[] = []): { source: string } | { files: Record<string, string>; mainPath: string; remappings: string[] } {
  const s = scannable(sources, name, remappings);
  return "single" in s ? { source: s.single } : { files: s.files, mainPath: s.mainPath, remappings: s.remappings };
}

const BLOCKSCOUT = "https://api.blockscout.com";

interface BlockscoutContract {
  name?: string;
  language?: string;
  compiler_version?: string;
  file_path?: string;
  source_code?: string;
  additional_sources?: { file_path?: string; source_code?: string }[];
  compiler_settings?: { remappings?: string[] };
  implementations?: { address_hash?: string; address?: string; name?: string }[];
}

/**
 * The source to scan for an address. A proxy's own source is a forwarder with nothing to attack, so when
 * the address is a proxy with exactly one implementation (EIP-1967, transparent, beacon, as Sourcify or
 * Blockscout resolved it), the implementation's verified source is returned instead, with `proxy` set.
 * A proxy with several implementations (a diamond's facets) is returned as itself.
 */
export async function lookupAddressSource(address: string, fetchImpl: typeof fetch = fetch, blockscoutKey: string | undefined = process.env.SCAN_BLOCKSCOUT_API_KEY): Promise<AddressSource> {
  const looked = await lookupOne(address, fetchImpl, blockscoutKey);
  const implementation = looked.implementations?.length === 1 ? looked.implementations[0].address : undefined;
  if (!implementation || implementation.toLowerCase() === address.toLowerCase()) return looked;
  let behind: AddressSource;
  try {
    behind = await lookupOne(implementation, fetchImpl, blockscoutKey);
  } catch (error) {
    if (error instanceof AddressLookupError && error.kind === "not-verified") {
      throw new AddressLookupError(`this address is a proxy (${looked.name}); the contract behind it, at ${implementation}, has no verified source Kestrel can read, so there is nothing to scan.`, "not-verified");
    }
    throw error;
  }
  return { ...behind, proxy: { address, name: looked.name } };
}

/** One address, no proxy following. Sourcify first (free, no key). Then, when a key is set
 *  (SCAN_BLOCKSCOUT_API_KEY), Blockscout's PRO API: many contracts on this chain are verified there only.
 *  The key is never logged or echoed. */
async function lookupOne(address: string, fetchImpl: typeof fetch, blockscoutKey: string | undefined): Promise<AddressSource> {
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
  const response = await get(fetchImpl, `${SOURCIFY}/contract/${ADDRESS_SCAN_CHAIN_ID}/${address}?fields=sources,compilation,proxyResolution`);
  if (response.status === 404) return null;
  if (!response.ok) throw new AddressLookupError(`the verified-source lookup service answered ${response.status}`, "fetch-failed");
  const body = (await response.json().catch(() => null)) as SourcifyContract | null;
  if (!body?.sources || !body.compilation) throw new AddressLookupError("the verified-source lookup service returned nothing usable", "fetch-failed");
  if (body.compilation.language !== "Solidity") throw new AddressLookupError(`this contract is ${body.compilation.language}, which Kestrel does not scan`, "not-verified");
  const implementations = body.proxyResolution?.isProxy ? implementationList(body.proxyResolution.implementations?.map((i) => ({ address: i.address, name: i.name }))) : [];
  return { address, name: body.compilation.name, compiler: body.compilation.compilerVersion.split("+")[0], implementations, ...scannedFields(body.sources, body.compilation.name, body.compilation.compilerSettings?.remappings ?? []) };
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
  const implementations = implementationList(body.implementations?.map((i) => ({ address: i.address_hash ?? i.address, name: i.name })));
  return { address, name: body.name ?? "Contract", compiler: (body.compiler_version ?? "").replace(/^v/, "").split("+")[0], implementations, ...scannedFields(sources, body.name ?? "Contract", body.compiler_settings?.remappings ?? []) };
}

/** Well-formed, distinct implementation addresses (the zero address means "not set"). */
function implementationList(raw: { address?: string; name?: string }[] | undefined): { address: string; name?: string }[] {
  const seen = new Set<string>();
  const out: { address: string; name?: string }[] = [];
  for (const item of raw ?? []) {
    const address = item.address ?? "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) || /^0x0{40}$/.test(address) || seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    out.push({ address, ...(item.name ? { name: item.name } : {}) });
  }
  return out;
}

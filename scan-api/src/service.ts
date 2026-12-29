// Kestrel's paid scan API. Node's own http module, no framework.
//
//   GET  /v1                 what this is, the price, the limits (free)
//   GET  /.well-known/x402   machine-readable description of the paid endpoint (free)
//   GET  /.well-known/x402.json  the same, plus the top-level fields seller manifests carry (network,
//                            payTo, per-resource method and price) so directories that read manifests list it
//   GET  /v1/free/<wallet>   free scans that wallet has left today (free)
//   GET  /v1/usage[?days=N]  daily counts of scans by address, partner and paid scans (numbers only, free)
//   GET  /v1/scan-result/<id>        a shared result (none found or could not check) by its shareId
//   GET  /v1/scan-address/<address>  free scan of a verified contract (per-IP caps, or a partner key). Never
//                            returns exploit code; nothing scanned is a 422 and a run past the deadline a
//                            504, and neither uses a scan from the quota
//   GET  /v1/scan            the 402 offer only (an x402 directory's probe; never scans). A POST with no
//                            body or {} and no payment gets the same 402
//   POST /v1/scan            { source, scenarioEth?, condition? } -> Kestrel's search result (paid, x402;
//                            or free for a token holder with a holder pass, a few a day: see freeScans)
//                            Forgiving: no Scenario is fine (one is written), no or bad condition is fine
//                            (the likely ones are checked too), no ETH gets a 10 ETH scenario.
//
// Order of work for a scan: check the request (a bad request is never charged), check the queue
// (a full queue is never charged), compile it before the 402 offer (a contract that cannot be scanned
// gets a 400 before anything is signed), check the payment, prepare the scan again (a paid retry must
// not be refused, but still never charged), settle the payment on chain, then run the search.
// One scan at a time: each one compiles and starts local chains, and the host is small.
// The contract source is kept in memory for the scan only: it is never written to disk by this
// service or logged. (The runner compiles it in a temporary folder that is deleted afterwards.)

import { createHash } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Address, formatUnits, isAddress } from "viem";
import { type Condition, solidityCodeLength, validateCondition } from "@enclaus/core";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { type AddressSource, AddressLookupError, lookupAddressSource } from "./address-lookup.ts";
import { flattenSources, removeWorkdir } from "@enclaus/runner";
import { PrepareError, type Prepared, asProxyImplementation, prepareScan } from "@enclaus/kestrel";
import type { FreeQuota } from "./free-quota.ts";
import { HolderPassError, parseHolderPass, utcDay, verifyHolderPass } from "./holder-pass.ts";
import { USAGE_EVENTS, type UsageEvent, type UsageStats } from "./usage-stats.ts";
import { type NearEntry, type Payload, createNearIntents, nearPayload } from "./near-intents.ts";
import { type Payment, PaymentError, type PriceConfig, type SettleResult, encodeHeader, parsePaymentHeader, paymentRequired, requirements, verifyOffChain } from "./x402.ts";
import { withNextStep } from "./could-not-check.ts";
import { RESULT_ID, type ScanResults, sharedResultOf } from "./scan-results.ts";

export const VERSION = "0.1.0";
/** Code limit: characters of Solidity with comments left out (license headers and NatSpec do not count). */
export const MAX_CODE_CHARS = 100_000;
/** Raw limit on the source as sent, comments included, so a request cannot be padded without end. */
export const MAX_SOURCE_CHARS = 400_000;
/** Raw limit on any request body (JSON escaping makes it larger than the source). */
const MAX_BODY_BYTES = 600_000;
/** Scans held at once (running + queued). Agents and evaluations send several requests together. */
const DEFAULT_MAX_WAITING = 10;
/** How long a compile verdict for an unpaid request is remembered (only its hash, never the source). */
const VERDICT_TTL_MS = 10 * 60_000;
const MAX_VERDICTS = 200;
/** Scans that run side by side (each compiles and runs anvil; the server has 2 CPUs). */
const DEFAULT_CONCURRENT = 2;
/** Whole-request deadline for a scan by address (lookup, queue, flatten, compile, search). */
export const DEFAULT_ADDRESS_DEADLINE_MS = 45_000;
/** Time kept back from the search budget (a candidate already running is not interrupted): 8 s, or a
 *  quarter of a shorter deadline. */
const searchMarginMs = (deadlineMs: number) => Math.min(8_000, Math.floor(deadlineMs / 4));

/** Thrown when a scan by address runs out of its deadline. */
class DeadlineError extends Error {}

export interface ServiceOptions {
  price: PriceConfig;
  /** Public base URL, used in the payment requirements (e.g. https://kestrel.enclaus.dev). */
  publicUrl: string;
  search: (input: SearchInput) => Promise<SearchResult>;
  settle: (payment: Payment) => Promise<SettleResult>;
  relayer: string;
  /**
   * Holder discount (off when unset): a payer holding enough of the Enclaus token pays `price`
   * instead of the full price. The caller may name its paying wallet up front (header X-Payer or
   * ?payer=) to get the lower price offer; the payment is accepted at that price only if the wallet
   * that actually signed it holds enough, so naming someone else's wallet gains nothing.
   */
  discount?: { price: bigint; minTokens: string; tokenSymbol: string; isHolder: (wallet: Address) => Promise<boolean> };
  /**
   * Free scans for token holders (off when unset): a request with header X-Holder-Pass (holder-pass.ts)
   * from a wallet that holds enough tokens right now and has free scans left today runs without payment.
   * Any failed check falls back to the normal payment offer, with the reason in `freeScan`.
   */
  freeScans?: {
    quota: FreeQuota;
    minTokens: string;
    tokenSymbol: string;
    isHolder: (wallet: Address) => Promise<boolean>;
    /** viem verifyMessage on a chain client (accepts ERC-1271 smart-contract wallets too). */
    verify: (args: { address: Address; message: string; signature: `0x${string}` }) => Promise<boolean>;
  };
  /**
   * Free scans of a deployed, verified contract by address: no wallet, no payment. Single file only
   * (see address-lookup.ts). Capped per caller IP and in total per day; off when unset.
   */
  addressScans?: {
    /** Keyed by caller IP. */
    perIp: FreeQuota;
    /** Keyed by a constant key ("all"): the daily ceiling across every caller. */
    total: FreeQuota;
    /**
     * Partners with their own daily quota (e.g. Sigil Kept): a request with header X-Partner-Key whose
     * SHA-256 is listed here skips the per-IP and total caps and counts against `quota`, keyed by the
     * partner's name. Only hashes are held, so the config never contains a usable key.
     */
    partners?: { quota: FreeQuota; byKeyHash: Map<string, string> };
    /**
     * One deadline for a whole scan by address, from the moment the request arrives: lookup, queue wait,
     * flatten, compile and search (default 45 s). Past it the caller gets a 504 and the quota back.
     * Partner gateways that charge per answer need a hard ceiling under their own timeout.
     */
    deadlineMs?: number;
    /** Per-partner override of deadlineMs, keyed by partner name. */
    partnerDeadlineMs?: Map<string, number>;
    /** Test seam: default lookupAddressSource (Sourcify over HTTPS). */
    lookup?: (address: string) => Promise<LookedUp>;
  };
  /** Test seam: turns the request into what Kestrel scans (default: prepareScan, which compiles). */
  prepare?: (request: ScanRequest) => Promise<Prepared>;
  maxCandidates?: number;
  timeBudgetMs?: number;
  /** Scans held at once, running or queued; more get a 503 before any payment (default 10). */
  maxWaiting?: number;
  /** Scans run side by side (default 2). */
  concurrent?: number;
  /** One line per paid scan: outcome and timing only, never the source (default console.log). */
  log?: (line: string) => void;
  /** Daily counts that survive a redeploy (usage-stats.ts); off when unset. */
  usage?: UsageStats;
  /**
   * Shareable results of scans by address (scan-results.ts): a none-found or could-not-check answer gets a
   * shareId and shareUrl, readable at GET /v1/scan-result/<id>. A scan where an attack worked never does.
   * Off when unset.
   */
  results?: ScanResults;
  /**
   * Cross-chain payment (near-intents.ts): the 402 also offers USDC on Base and Arbitrum, delivered to
   * payTo as USDG on Robinhood Chain by NEAR Intents. Off when unset.
   */
  near?: ReturnType<typeof createNearIntents>;
  /** How long one request waits for a pending cross-chain payment before answering settlement_pending (default 20 s). */
  nearWaitMs?: number;
  now?: () => bigint;
}

export interface ScanRequest {
  source: string;
  scenarioEth?: string;
  /** The caller's idea of "broken"; null when missing or malformed (then the likely ones are used). */
  condition: Condition | null;
  /** The only contract the scan may deploy: the verified contract's name (scan by address), or the caller's `target` (paid scan). */
  targetName?: string;
}

/** A verified source as the lookup returns it; a test stand-in may leave out the address. */
type LookedUp = Omit<AddressSource, "address"> & { address?: string };

/** A Solidity identifier, as a caller may name the target contract. */
const CONTRACT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

class HttpError extends Error {
  status: number;
  /** Set when the message may quote the caller's source (compiler output): logs show this code instead. */
  logReason?: string;
  constructor(status: number, message: string, logReason?: string) {
    super(message);
    this.status = status;
    this.logReason = logReason;
  }
}

/** Checks a scan request without charging anything. Forgiving about everything but the source. */
export function parseScanRequest(body: unknown): ScanRequest {
  const input = (body ?? {}) as Record<string, unknown>;
  // Agents name the field differently; accept the obvious aliases.
  const raw = [input.source, input.code, input.contract, input.solidity].find((value) => typeof value === "string" && value.trim().length > 0);
  if (typeof raw !== "string") throw new HttpError(400, "source is required: the Solidity code to scan (one file)");
  if (raw.length > MAX_SOURCE_CHARS) throw new HttpError(413, `source is limited to ${MAX_SOURCE_CHARS.toLocaleString("en-US")} characters as sent, comments included`);
  const code = solidityCodeLength(raw);
  if (code > MAX_CODE_CHARS) throw new HttpError(413, `source is limited to ${MAX_CODE_CHARS.toLocaleString("en-US")} characters of code (comments do not count); this one has ${code.toLocaleString("en-US")}`);
  if (!/\bcontract\s+[A-Za-z_]/.test(raw)) throw new HttpError(400, "source must contain at least one Solidity contract");
  const eth = input.scenarioEth === undefined || input.scenarioEth === null ? undefined : String(input.scenarioEth);
  const scenarioEth = eth !== undefined && /^\d{1,4}(\.\d{1,18})?$/.test(eth) && Number(eth) <= 1000 ? eth : undefined;
  let condition: Condition | null = null;
  try {
    const given = (typeof input.condition === "string" ? JSON.parse(input.condition) : input.condition) as Condition | undefined;
    if (given) {
      validateCondition(given);
      condition = given;
    }
  } catch {
    condition = null; // a malformed condition is replaced by the likely ones, not refused
  }
  // The contract to check, when the source holds several (a flattened file): `target`, or the aliases agents use.
  const named = [input.target, input.targetContract, input.contractName].find((value) => value !== undefined && value !== null && value !== "");
  if (named !== undefined && (typeof named !== "string" || !CONTRACT_NAME.test(named.trim()))) throw new HttpError(400, "target must be the name of one contract in the source, e.g. \"MyVault\"");
  return { source: raw, scenarioEth, condition, ...(typeof named === "string" ? { targetName: named.trim() } : {}) };
}

/** A condition in plain words, for the summary. */
export function conditionInWords(condition: Condition): string {
  if (condition.template === "funds-leave") {
    if (condition.asset.kind === "eth") return "an attacker walks away with ETH the contract held";
    return condition.asset.getter ? `an attacker walks away with the ${condition.asset.getter.replace("()", "")} tokens the contract held` : "an attacker ends up with more of the contract's own token";
  }
  if (condition.template === "role-taken") return `an attacker becomes ${condition.getter.replace("()", "")}`;
  if (condition.template === "flag-flips") return `an attacker turns ${condition.getter.replace("()", "")} ${condition.to}`;
  // Before this branch, a target-loses condition was described as "the rule undefined undefined undefined breaks".
  if (condition.template === "target-loses") {
    if (condition.measure.kind === "eth") return "the contract loses ETH it held";
    if (condition.measure.kind === "erc20") return "the contract loses tokens it held";
    return `${condition.measure.signature.replace("()", "")} goes down`;
  }
  return `the rule ${condition.lhs} ${condition.op} ${condition.rhs} breaks`;
}

/** A ready-to-relay answer in plain words, so whoever called the scan can pass it on as it is. */
export function summaryOf(result: { found: boolean; tried: number; exploitSource: string | null; condition: Condition | null; conditionsChecked: Condition[]; functionsUsed: string[]; reason: string | null }, exploitReturned = true): string {
  const broke = result.condition ?? result.conditionsChecked[0];
  if (result.found && broke) {
    const used = result.functionsUsed.length ? ` The exploit calls ${result.functionsUsed.join(", ")}.` : "";
    return `Exploitable. Kestrel wrote an exploit and ran it on a fresh chain, and it worked: ${conditionInWords(broke)}.${used} ${exploitReturned ? "The exploit contract (its run(target) is the attack) is in exploitSource." : "The exploit code is not returned for a scan by address."} Fix the contract and scan it again before deploying.`;
  }
  const checked = result.conditionsChecked.map(conditionInWords).join("; ");
  if (result.tried === 0 && result.reason) return `No result: ${result.reason}`;
  return `No working exploit found. Kestrel tried ${result.tried} candidate exploits on a fresh chain and none made any of these happen: ${checked}. This is not an audit and does not prove the contract is safe; other bugs or other ways to break it may exist.`;
}

export function createScanService(options: ServiceOptions): Server {
  const now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const maxCandidates = options.maxCandidates ?? 40;
  const timeBudgetMs = options.timeBudgetMs ?? 90_000;
  const scanUrl = `${options.publicUrl.replace(/\/$/, "")}/v1/scan`;
  const description = "Kestrel exploit scan: tries up to 40 candidate exploits against your Scenario contract and returns the first one that makes the condition true, checked twice on fresh chains.";
  const req402 = requirements(options.price, scanUrl, description);
  const discountPrice = options.discount ? { ...options.price, amount: options.discount.price } : null;
  const req402Discount = discountPrice ? requirements(discountPrice, scanUrl, `${description} Holder price.`) : null;
  /** The holder price applies only to a wallet that holds enough tokens; any failure to check means full price. */
  const holds = async (wallet: string | undefined) =>
    Boolean(options.discount && wallet && isAddress(wallet) && (await options.discount.isHolder(wallet as Address).catch(() => false)));
  const maxWaiting = options.maxWaiting ?? DEFAULT_MAX_WAITING;
  const concurrent = Math.max(1, options.concurrent ?? DEFAULT_CONCURRENT);
  const log = options.log ?? ((line: string) => console.log(line));
  const count = (event: UsageEvent) => options.usage?.count(event, utcDay(now()));
  let waiting = 0;
  // A small slot pool: at most `concurrent` jobs run, the rest wait in arrival order.
  let running = 0;
  const parked: Array<() => void> = [];
  async function inSlot<T>(work: () => Promise<T>, deadline?: number): Promise<T> {
    if (running >= concurrent) {
      await new Promise<void>((resolve, reject) => {
        const turn = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        parked.push(turn);
        // A caller with a deadline leaves the queue when it runs out, without taking a slot.
        const timer = deadline === undefined ? null : setTimeout(() => {
          const at = parked.indexOf(turn);
          if (at >= 0) parked.splice(at, 1);
          reject(new DeadlineError("deadline reached while queued"));
        }, Math.max(0, deadline - Date.now()));
      });
    }
    running++;
    try {
      return await work();
    } finally {
      running--;
      parked.shift()?.();
    }
  }

  const info = () => ({
    name: "Kestrel scan API",
    version: VERSION,
    endpoint: scanUrl,
    price: { amount: options.price.amount.toString(), asset: options.price.asset, symbol: "USDG", decimals: 6, network: req402.network },
    payment: "x402 exact scheme (EIP-3009 transferWithAuthorization), settled by this server. Charged per scan, found or not.",
    crossChain: options.near
      ? { from: options.near.origins.map((o) => ({ network: o.network, asset: o.asset, label: o.label })), how: "x402 exact scheme, near-intents delivery (transaction-proof, instrument mode): send a quote payload, deposit the quoted amount to the quoted payTo on your chain, retry with the transaction id. NEAR Intents delivers the price as USDG on Robinhood Chain; their swap and delivery fee is in the quoted amount, and anything unused goes back to your refundTo." }
      : null,
    limits: { sourceCharacters: MAX_CODE_CHARS, sourceCharactersNote: "characters of code; comments do not count", sourceCharactersRaw: MAX_SOURCE_CHARS, candidates: maxCandidates, timeBudgetSeconds: timeBudgetMs / 1000, concurrent, waiting: maxWaiting },
    privacy: "The source is used in memory for the scan and never stored or logged. Scans run on our server, not in an enclave.",
    holderDiscount: options.discount
      ? { amount: options.discount.price.toString(), minTokens: options.discount.minTokens, token: options.discount.tokenSymbol, how: "Send header X-Payer: <your paying wallet> (or ?payer=) to get the holder price offer." }
      : null,
    freeScans: options.freeScans
      ? { perDay: options.freeScans.quota.perDay, minTokens: options.freeScans.minTokens, token: options.freeScans.tokenSymbol, resets: "00:00 UTC", how: "Send header X-Holder-Pass: <wallet>.<validUntil>.<signature>, a signed holder pass (see the docs). Without free scans left, the normal payment offer comes back." }
      : null,
    addressScans: options.addressScans
      ? { endpoint: `${options.publicUrl.replace(/\/$/, "")}/v1/scan-address/<address>`, perIpPerDay: options.addressScans.perIp.perDay, totalPerDay: options.addressScans.total.perDay, deadlineSeconds: (options.addressScans.deadlineMs ?? DEFAULT_ADDRESS_DEADLINE_MS) / 1000, note: "GET, no wallet, free. For a contract verified on Sourcify or Blockscout; a multi-file contract is flattened and scanned. Returns the verdict, what broke and the functions the exploit calls, never the exploit code. Nothing scanned is a 422 (kind setup-reverted, no-callable-functions or nothing-scanned) and a run past the deadline a 504 (kind timeout); neither uses a scan from the quota." }
      : null,
    usage: options.usage ? `${options.publicUrl.replace(/\/$/, "")}/v1/usage` : null,
    docs: "https://enclaus.dev/docs/scan-api",
    relayer: options.relayer,
  });

  const prepare = options.prepare ?? prepareScan;

  /** The cross-chain accepts[] entries (none when off or when NEAR Intents cannot quote right now). */
  const nearEntries = async (): Promise<NearEntry[]> => (options.near ? await options.near.entries(scanUrl, description) : []);
  const nearWaitMs = options.nearWaitMs ?? 20_000;

  /**
   * A cross-chain payment (near-intents.ts). A quote payload gets the second 402 with the deposit address.
   * A transfer payload is checked (token, origin transfer, delivery by NEAR Intents, receipt on Robinhood
   * Chain); while it is pending the answer is settlement_pending and nothing runs. Once it is ready the
   * request is prepared first: a source that cannot be scanned is refused before the claim, so the paid
   * deposit stays redeemable with a source that can.
   */
  async function crossChain(decoded: Payload, request: ScanRequest, req: IncomingMessage, res: ServerResponse) {
    const near = options.near!;
    if (decoded.payload?.type === "quote") {
      await checkScannable(request);
      const quoted = await near.quote(decoded, scanUrl, description, callerIp(req));
      const body = paymentRequired(req402, "quote ready: deposit the amount to payTo on the origin network, then retry with payload.transactionId", [], [quoted]);
      res.setHeader("PAYMENT-REQUIRED", encodeHeader(body));
      count("offer");
      log(`cross-chain quote sent (402) network=${quoted.network} amount=${quoted.amount}`);
      return send(res, 402, body);
    }
    if (waiting >= maxWaiting) throw new HttpError(503, "busy: try again in a minute (your payment is not claimed; retry with the same payload)");
    let settled = await near.settle(decoded, scanUrl);
    const waitUntil = Date.now() + nearWaitMs;
    while (settled.kind === "pending" && Date.now() + 4_000 < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      settled = await near.settle(decoded, scanUrl);
    }
    if (settled.kind === "pending") {
      res.setHeader("PAYMENT-RESPONSE", encodeHeader(settled.receipt));
      res.setHeader("retry-after", "10");
      log(`cross-chain payment pending status=${(settled.receipt.extra as { status?: string }).status}`);
      return send(res, 402, { ...paymentRequired(req402, "settlement pending: retry with the same payload in a few seconds"), payment: settled.receipt, reason: "settlement_pending" });
    }
    const ready = settled;
    waiting++;
    const received = Date.now();
    try {
      const result = await inSlot(async () => {
        const started = Date.now();
        let prepared: Prepared;
        try {
          prepared = await prepare(request);
        } catch (error) {
          if (error instanceof PrepareError) {
            count("refused");
            log(`cross-chain refused before claim: reason=${error.reason}`);
            throw new HttpError(400, `${error.message} (your payment was not used: retry with a source that compiles and the same payment)`, error.reason);
          }
          throw error;
        }
        if (!ready.claim()) throw new PaymentError("duplicate_settlement", "this payment was already used for a scan");
        const scanned = await scan(prepared);
        count("paid-scan");
        if (scanned.found) count("found");
        log(`cross-chain scan found=${scanned.found} tried=${scanned.tried} network=${ready.receipt.network} waitedMs=${started - received} scanMs=${Date.now() - started}`);
        return scanned;
      });
      res.setHeader("PAYMENT-RESPONSE", encodeHeader(ready.receipt));
      res.setHeader("X-PAYMENT-RESPONSE", encodeHeader(ready.receipt));
      return send(res, 200, { ...result, payment: ready.receipt });
    } finally {
      waiting--;
    }
  }

  // Compile verdicts for requests that were checked before the 402 offer, keyed by a hash of the
  // request, so an agent that asks again (or a marketplace that retries) does not compile twice.
  // Only the hash, the outcome and the time are kept: never the source.
  const verdicts = new Map<string, { error: string | null; reason?: string; at: number }>();
  const requestKey = (request: ScanRequest) =>
    createHash("sha256").update(JSON.stringify([request.source, request.scenarioEth ?? null, request.condition ?? null, request.targetName ?? null])).digest("hex");
  function remember(key: string, error: string | null, reason?: string) {
    verdicts.delete(key);
    verdicts.set(key, { error, reason, at: Date.now() });
    while (verdicts.size > MAX_VERDICTS) verdicts.delete(verdicts.keys().next().value as string);
  }

  /** Compiles the request before the payment offer: a contract that cannot be scanned gets a 400 here,
   *  so a payer never signs for a call that would be refused. Uses a queue slot like a scan. */
  async function checkScannable(request: ScanRequest): Promise<void> {
    const key = requestKey(request);
    const known = verdicts.get(key);
    if (known && Date.now() - known.at < VERDICT_TTL_MS) {
      if (known.error) throw new HttpError(400, `${known.error} (nothing was charged)`, known.reason);
      return;
    }
    if (waiting >= maxWaiting) throw new HttpError(503, "busy: try again in a minute (nothing was charged)");
    waiting++;
    try {
      await inSlot(() => prepare(request));
      remember(key, null);
    } catch (error) {
      if (!(error instanceof PrepareError)) throw error;
      remember(key, error.message, error.reason);
      count("refused");
      log(`refused before offer: reason=${error.reason} chars=${request.source.length}`);
      throw new HttpError(400, `${error.message} (nothing was charged)`, error.reason);
    } finally {
      waiting--;
    }
  }

  /** Scans the prepared setup; if it cannot be deployed, tries the fallbacks, and if every one fails
   *  still answers (found: false, with the reason) rather than an error: the caller has paid. */
  async function scan(prepared: Prepared, deadline?: { at: number; marginMs: number }) {
    let lastError = "";
    // With a deadline, each attempt gets only the time that is left (never a fresh full budget).
    const budget = () => {
      if (deadline === undefined) return timeBudgetMs;
      const left = deadline.at - Date.now() - deadline.marginMs;
      if (left <= 0) throw new DeadlineError("deadline reached before the search");
      return Math.min(timeBudgetMs, left);
    };
    for (const attempt of [prepared, ...(prepared.fallbacks ?? [])]) {
      try {
        const result = await scanOnce(attempt, budget());
        // The caller's own setup deployed but found nothing: it may have set the contract up wrong
        // (wrong contract, no funds), so try the API's own setup once before answering "not found".
        const own = prepared.fallbacks?.find((f) => f.ownSetup);
        if (!result.found && attempt === prepared && own) {
          try {
            const second = await scanOnce(own, budget());
            if (second.found) return second;
          } catch (error) {
            if (error instanceof DeadlineError) return result;
            // our own setup did not deploy either: keep the caller's answer
          }
        }
        return result;
      } catch (error) {
        if (error instanceof DeadlineError) throw error;
        lastError = ((error as { shortMessage?: string }).shortMessage ?? (error as Error).message).split(String.fromCharCode(10))[0].slice(0, 200);
        console.error("scan setup failed, trying the next one"); // no message: a revert reason is text from the source
      }
    }
    return {
      found: false,
      summary: `No result: the contract could not be set up on a fresh chain (its deployment reverted), so nothing was scanned. Send the contract without a Scenario, or a Scenario whose constructor deploys it without reverting.`,
      exploitSource: null, profile: null, tried: 0, durationMs: 0,
      reason: `the contract could not be set up on a fresh chain (its deployment reverted: ${lastError}). Send the contract without a Scenario, or a Scenario whose constructor deploys it without reverting.`,
      condition: null, conditionsChecked: prepared.conditions, scenarioEth: prepared.scenarioEth, notes: prepared.notes, functionsSeen: [], functionsUsed: [] as string[], contractName: prepared.target ?? null,
    };
  }

  async function scanOnce(prepared: Prepared, budgetMs = timeBudgetMs) {
    const result = await options.search({
      source: prepared.source,
      scenarioEth: prepared.scenarioEth,
      condition: prepared.conditions[0],
      conditions: prepared.conditions,
      guessed: prepared.guessed,
      maxCandidates,
      timeBudgetMs: budgetMs,
    });
    const exploitSource = result.exploitSource ?? null;
    const functionsUsed = exploitSource ? [...new Set(result.surface.filter((fn) => exploitSource.includes(`"${fn.signature}"`)).map((fn) => `${fn.contract}.${fn.signature}`))] : [];
    const summary = summaryOf({ found: result.found, tried: result.tried, exploitSource, condition: result.condition ?? null, conditionsChecked: prepared.conditions, functionsUsed, reason: result.reason ?? null });
    return {
      found: result.found,
      summary,
      exploitSource,
      functionsUsed,
      profile: result.profile ?? null,
      tried: result.tried,
      durationMs: result.durationMs,
      reason: result.reason ?? null,
      // What the exploit broke (when found), and everything that was checked.
      condition: result.condition ?? null,
      conditionsChecked: prepared.conditions,
      scenarioEth: prepared.scenarioEth,
      notes: prepared.notes,
      functionsSeen: result.surface.map((fn) => `${fn.contract}.${fn.signature}`),
      // The contract this run deployed and checked (named by the caller or picked by Kestrel); null when the caller's Scenario chose it.
      contractName: prepared.target ?? null,
    };
  }

  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && (path === "/v1" || path === "/")) return send(res, 200, info());
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, waiting });
      if (req.method === "GET" && path.startsWith("/v1/scan-result/")) {
        const id = path.slice("/v1/scan-result/".length);
        const shared = options.results && RESULT_ID.test(id) ? options.results.get(id) : null;
        return shared ? send(res, 200, shared) : send(res, 404, { error: "no shared result with this id (unknown or expired)" });
      }
      // Daily usage counts (numbers only; no address, IP, wallet, source or exploit). Public: these are
      // the same figures the CLI prints, for the public metrics page. ?days=N (default 30, max 90).
      if (req.method === "GET" && path === "/v1/usage") {
        if (!options.usage) return send(res, 200, { on: false });
        const requested = Number(new URL(req.url ?? "/", "http://x").searchParams.get("days"));
        const days = Math.min(90, Math.max(1, Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 30));
        const rows = options.usage.recent(days);
        const byDay = new Map<string, Record<string, number>>();
        const totals: Record<string, number> = Object.fromEntries(USAGE_EVENTS.map((event) => [event, 0]));
        for (const row of rows) {
          const counts = byDay.get(row.day) ?? Object.fromEntries(USAGE_EVENTS.map((event) => [event, 0]));
          counts[row.event] = row.n;
          byDay.set(row.day, counts);
          if (row.event in totals) totals[row.event] += row.n;
        }
        return send(res, 200, {
          on: true,
          v: 1,
          asOf: Math.floor(Date.now() / 1000),
          windowDays: days,
          note: "Daily counts only. No address, IP, wallet, source or exploit is recorded here. An address-scan is a free scan by address; a partner-scan is one made with a partner key; a paid-scan is an x402 scan; -empty means the contract could not be set up so nothing was tried. aeon-pack-scan and mortise-scan count, on top of those, the scans by address sent by the Enclaus pack for Aeon and by the Mortise SDK or MCP server.",
          events: [...USAGE_EVENTS],
          days: [...byDay.entries()].map(([day, counts]) => ({ day, counts })).sort((a, b) => (a.day < b.day ? 1 : -1)),
          totals,
        });
      }
      if (req.method === "GET" && path === "/.well-known/x402") {
        return send(res, 200, { x402Version: 2, resources: [{ method: "POST", url: scanUrl, description, accepts: [req402, ...(await nearEntries())] }] });
      }
      // The manifest shape (as Spraay and Agent402 serve it, and MiraiFi's seller directory reads it, checked
      // in their public code 2026-12-29): a top-level network and payTo name where the seller is paid; each
      // resource has its URL, method and a non-zero price. Kept a superset of the body above, so readers of
      // either shape find the same offer.
      if (req.method === "GET" && path === "/.well-known/x402.json") {
        return send(res, 200, {
          x402Version: 2,
          name: "Kestrel exploit scan (Enclaus)",
          network: "eip155:4663",
          payTo: options.price.payTo,
          resources: [{ resource: scanUrl, url: scanUrl, method: "POST", name: "Kestrel exploit scan", price: `$${formatUnits(options.price.amount, 6)}`, description, accepts: [req402, ...(await nearEntries())] }],
        });
      }
      // Free scans left today for one wallet (public: the count is not a secret, and there is no pass to check).
      const freeMatch = req.method === "GET" ? /^\/v1\/free\/(0x[0-9a-fA-F]{40})$/.exec(path) : null;
      if (freeMatch) {
        if (!options.freeScans) return send(res, 200, { on: false });
        return send(res, 200, { on: true, perDay: options.freeScans.quota.perDay, leftToday: options.freeScans.quota.left(freeMatch[1], utcDay(now())), resets: "00:00 UTC", minTokens: options.freeScans.minTokens, token: options.freeScans.tokenSymbol });
      }
      const addressMatch = req.method === "GET" ? /^\/v1\/scan-address\/(0x[0-9a-fA-F]{40})$/.exec(path) : null;
      if (addressMatch) {
        const addressScans = options.addressScans;
        if (!addressScans) return send(res, 404, { error: "scanning by address is not on" });
        const address = addressMatch[1];
        const ip = callerIp(req);
        // Known integrations tag their requests (X-Enclaus-Client: <client>/<version>), so their scans can be counted (a number only).
        const clientEvent = integrationEvent(header1(req, "x-enclaus-client"));
        const day = utcDay(now());
        const received = Date.now();
        // A partner key, when sent, must be right: a wrong one is refused rather than quietly treated as public.
        const partnerKey = header1(req, "x-partner-key")?.trim();
        let partner: { name: string; quota: FreeQuota } | null = null;
        if (partnerKey) {
          const name = addressScans.partners?.byKeyHash.get(createHash("sha256").update(partnerKey).digest("hex"));
          if (!name || !addressScans.partners) return send(res, 401, { error: "unknown partner key" });
          partner = { name, quota: addressScans.partners.quota };
        }
        if (partner) {
          if (partner.quota.left(partner.name, day) <= 0) return send(res, 429, { error: `the partner quota for scans by address is used up (${partner.quota.perDay} a day, reset at 00:00 UTC)` });
        } else {
          if (addressScans.perIp.left(ip, day) <= 0) return send(res, 429, { error: `free scans by address are limited to ${addressScans.perIp.perDay} per IP per day, reset at 00:00 UTC` });
          if (addressScans.total.left("all", day) <= 0) return send(res, 429, { error: `the free daily budget for scans by address is used up (${addressScans.total.perDay} a day, reset at 00:00 UTC)` });
        }
        const takeOne = (): boolean => {
          if (partner) return partner.quota.take(partner.name, day);
          if (!addressScans.perIp.take(ip, day)) return false;
          if (!addressScans.total.take("all", day)) {
            addressScans.perIp.release(ip, day);
            return false;
          }
          return true;
        };
        const giveBack = () => {
          if (partner) return partner.quota.release(partner.name, day);
          addressScans.perIp.release(ip, day);
          addressScans.total.release("all", day);
        };
        // Every refusal carries this when a valid partner key was sent, so a could-not-check never looks
        // like a public per-IP fallback. A refusal consumes no quota, so leftToday is unchanged.
        const partnerInfo = () => (partner ? { partner: { name: partner.name, leftToday: partner.quota.left(partner.name, day), perDay: partner.quota.perDay } } : {});
        if (waiting >= maxWaiting) return send(res, 503, { error: "busy: try again in a minute", ...partnerInfo() });
        // One deadline for the whole request, counted from now: lookup, queue wait, flatten, compile and
        // search all come out of it. Past it the caller gets a 504 and the quota back, even if a candidate
        // is still running in the background (it finishes there and its result is dropped).
        const deadlineMs = (partner && addressScans.partnerDeadlineMs?.get(partner.name)) || addressScans.deadlineMs || DEFAULT_ADDRESS_DEADLINE_MS;
        const deadline = received + deadlineMs;
        let abandoned = false;
        let took = false;
        const giveBackOnce = () => {
          if (!took) return;
          took = false;
          giveBack();
        };
        const notCounted = partner ? "This did not count against the partner quota." : "This did not use one of your free scans.";
        type AddressAnswer = { status: number; body: Record<string, unknown> };
        // For the shareable result: the verified name, once the lookup has found it.
        let lookedName: string | undefined;
        // Adds shareId/shareUrl to a none-found or could-not-check answer (never to a hit, see scan-results.ts).
        const shared = (status: number, body: Record<string, unknown>): Record<string, unknown> => {
          if (!options.results) return body;
          const result = sharedResultOf(status, body, address);
          if (!result) return body;
          const id = options.results.save({ ...result, contractName: result.contractName ?? lookedName });
          return id ? { ...body, shareId: id, shareUrl: `${options.results.pageUrl}${id}` } : body;
        };
        waiting++;
        const work = (async (): Promise<AddressAnswer> => {
          let looked: LookedUp;
          try {
            looked = await (addressScans.lookup ?? lookupAddressSource)(address);
            lookedName = looked.name;
          } catch (error) {
            if (error instanceof AddressLookupError) throw new HttpError(error.kind === "fetch-failed" ? 503 : 422, error.message, error.kind);
            throw error;
          }
          const outcome = await inSlot(async () => {
            const started = Date.now();
            const checkTime = () => {
              if (abandoned || Date.now() >= deadline) throw new DeadlineError("deadline reached");
            };
            checkTime();
            // A multi-file verified contract is flattened into one self-contained source first; a
            // flatten failure (an import we cannot resolve, a size cap) is a clear could-not-check, before any quota is used.
            let scanSource: string;
            if (looked.source !== undefined) {
              scanSource = looked.source;
            } else {
              const flat = await flattenSources(looked.files!, looked.mainPath!, looked.remappings);
              try {
                if (!flat.ok) throw new HttpError(422, `${looked.name} is verified across several files and could not be flattened to scan: ${flat.message}`, "flatten-failed");
                scanSource = flat.source;
              } finally {
                await removeWorkdir(flat.workdir);
              }
            }
            // Behind a proxy: the implementation is set up the way the proxy set it up (see asProxyImplementation).
            if (looked.proxy) scanSource = asProxyImplementation(scanSource).source;
            checkTime();
            let prepared: Prepared;
            try {
              prepared = await prepare({ source: scanSource, condition: null, targetName: looked.name });
              if (looked.proxy) prepared = { ...prepared, notes: [`${address} is a proxy (${looked.proxy.name}), so the scan checked the contract behind it, ${looked.name} at ${looked.address}, deployed fresh and initialized by the scan.`, ...prepared.notes] };
            } catch (error) {
              if (error instanceof PrepareError) throw new HttpError(400, `${looked.name} was fetched but could not be scanned: ${error.message}`, error.reason);
              throw error;
            }
            checkTime();
            // Counted only now that there is something to scan, and checked again in the same statement.
            if (!takeOne()) return null;
            took = true;
            const result = await scan(prepared, { at: deadline, marginMs: searchMarginMs(deadlineMs) });
            // Past the deadline the caller already has its 504 and the quota back: drop this result.
            if (abandoned) throw new DeadlineError("deadline reached during the search");
            count(`${partner ? "partner" : "address"}-scan${result.tried === 0 ? "-empty" : ""}` as UsageEvent);
            if (clientEvent) count(clientEvent);
            if (result.found) count("found");
            log(`address scan found=${result.found} tried=${result.tried} address=${address} name=${looked.name}${partner ? ` partner=${partner.name}` : ""} waitedMs=${started - received} scanMs=${Date.now() - started}`);
            return result;
          }, deadline);
          if (!outcome) return { status: 429, body: { error: `the ${partner ? "partner quota" : "free daily budget"} for scans by address is used up, reset at 00:00 UTC` } };
          if (outcome.tried === 0) {
            // Nothing was tried, so this was not a scan: give the quota back, and answer with an error so a
            // gateway that charges on any non-error answer does not charge for it.
            giveBackOnce();
            const reason = outcome.reason ?? "";
            if (/time budget used up/.test(reason)) throw new DeadlineError("deadline reached before the first candidate");
            // The paste-mode advice ("send a Scenario") means nothing here: the caller gave only an address.
            if (/could not be set up/.test(reason)) {
              return { status: 422, body: { error: `No result: Kestrel could not set ${looked.name} up on a fresh local chain on its own (deploying it with simple constructor values reverted), so nothing was scanned. Contracts behind a proxy, or that need specific constructor arguments or other contracts, often need a setup written by hand: paste the source with a Scenario contract in Pre-check. ${notCounted}`, kind: "setup-reverted" } };
            }
            if (/no state-changing functions/.test(reason)) {
              return { status: 422, body: { error: `No result: ${looked.name} has no state-changing functions Kestrel can call, so nothing was scanned. ${notCounted}`, kind: "no-callable-functions" } };
            }
            return { status: 422, body: { error: `No result: ${reason || "nothing was scanned"}. ${notCounted}`, kind: "nothing-scanned" } };
          }
          // Never the exploit code on a scan by address: the route is free and the contract is live, so a
          // working exploit would be handed to anyone who asks. The verdict, what broke and how stay.
          const { exploitSource, ...rest } = outcome;
          const summary = outcome.found ? summaryOf({ ...outcome, exploitSource }, false) : outcome.summary;
          return { status: 200, body: { ...rest, summary, payment: null, address, contractName: looked.name, compiler: looked.compiler, ...(looked.proxy ? { proxy: looked.proxy.name, implementation: looked.address } : {}) } };
        })();
        // The background work keeps its queue place until it really ends, whatever was answered.
        void work.catch(() => undefined).finally(() => waiting--);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
        });
        try {
          const answer = await Promise.race([work, timeout]);
          if (answer === "timeout") throw new DeadlineError("deadline reached");
          return send(res, answer.status, { ...shared(answer.status, withNextStep(answer.body, "address")), ...partnerInfo() });
        } catch (error) {
          if (error instanceof DeadlineError) {
            abandoned = true;
            giveBackOnce();
            log(`address timeout address=${address}${partner ? ` partner=${partner.name}` : ""} afterMs=${Date.now() - received}`);
            return send(res, 504, { ...shared(504, withNextStep({ error: "time limit reached, nothing charged", kind: "timeout" }, "address")), ...partnerInfo() });
          }
          // A could-not-check from lookup, flatten or setup (e.g. a Yul contract): send it here, with the partner
          // field and the kind, rather than letting it fall through to the generic handler that drops both.
          if (error instanceof HttpError) {
            if (error.status !== 400 || !error.message.includes("nothing was charged")) log(`address refusal ${error.status}${error.logReason ? ` kind=${error.logReason}` : ""} address=${address}${partner ? ` partner=${partner.name}` : ""}`);
            return send(res, error.status, { ...shared(error.status, withNextStep({ error: error.message, ...(error.logReason ? { kind: error.logReason } : {}) }, "address")), ...partnerInfo() });
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
      }

      if (path !== "/v1/scan") return send(res, 404, { error: "not found" });

      // A probe: GET, or a POST with no body or an empty JSON object and no payment. x402 directories
      // check a listed URL this way, so it gets the plain 402 offer. It never compiles or scans anything,
      // never charges and is not counted as an offer.
      const probe = async () => {
        const more = await nearEntries();
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(req402, undefined, more)));
        log(`probe answered (402) method=${req.method}`);
        return send(res, 402, paymentRequired(req402, "payment required: POST { source } with a payment", more));
      };
      if (req.method === "GET" || req.method === "HEAD") return await probe();
      if (req.method !== "POST") return send(res, 405, { error: "use POST" });

      const body = await readBody(req);
      const paid = Boolean(header1(req, "payment-signature") ?? header1(req, "x-payment"));
      if (!paid && isEmptyBody(body)) return await probe();
      if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new HttpError(415, "send JSON");
      const request = parseScanRequest(parseJson(body));
      if (waiting >= maxWaiting) throw new HttpError(503, "busy: try again in a minute (nothing was charged)");

      const header = header1(req, "payment-signature") ?? header1(req, "x-payment");
      const sendOffer = async (freeScan?: string) => {
        await checkScannable(request);
        const hint = header1(req, "x-payer") ?? new URL(req.url ?? "/", "http://x").searchParams.get("payer") ?? undefined;
        const offer = req402Discount && (await holds(hint)) ? req402Discount : req402;
        const more = await nearEntries();
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(offer, undefined, more)));
        count("offer");
        log(`offer sent (402) chars=${request.source.length}${freeScan ? " free=refused" : ""}`);
        return send(res, 402, { ...paymentRequired(offer, "payment required", more), ...(freeScan ? { freeScan } : {}) });
      };

      // A free scan for a token holder: only without a payment, and only when every check passes.
      const passHeader = header1(req, "x-holder-pass");
      if (!header && passHeader && options.freeScans) {
        const free = options.freeScans;
        const day = utcDay(now());
        let wallet: Address;
        try {
          const pass = parseHolderPass(passHeader);
          await verifyHolderPass(pass, now(), free.verify);
          wallet = pass.wallet;
        } catch (error) {
          if (error instanceof HolderPassError) return await sendOffer(error.message);
          throw error;
        }
        if (!(await free.isHolder(wallet).catch(() => false))) return await sendOffer(`this wallet holds fewer than ${free.minTokens} ${free.tokenSymbol}`);
        if (free.quota.left(wallet, day) <= 0) return await sendOffer(`no free scans left today (${free.quota.perDay} a day, reset at 00:00 UTC)`);
        waiting++;
        const received = Date.now();
        try {
          const outcome = await inSlot(async () => {
            const started = Date.now();
            let prepared: Prepared;
            try {
              prepared = await prepare(request);
              remember(requestKey(request), null);
            } catch (error) {
              if (error instanceof PrepareError) {
                remember(requestKey(request), error.message);
                throw new HttpError(400, `${error.message} (no free scan was used)`, error.reason);
              }
              throw error;
            }
            // Counted only now, when the scan is about to run (and checked again in the same statement).
            if (!free.quota.take(wallet, day)) return null;
            const result = await scan(prepared);
            count("free-scan");
            if (result.found) count("found");
            log(`free scan found=${result.found} tried=${result.tried} chars=${request.source.length} waitedMs=${started - received} scanMs=${Date.now() - started}`);
            return result;
          });
          if (!outcome) return await sendOffer(`no free scans left today (${free.quota.perDay} a day, reset at 00:00 UTC)`);
          return send(res, 200, { ...outcome, payment: null, free: { wallet, leftToday: free.quota.left(wallet, day), perDay: free.quota.perDay } });
        } finally {
          waiting--;
        }
      }

      if (!header) return await sendOffer(passHeader && !options.freeScans ? "free scans are not on yet" : undefined);
      const cross = options.near ? nearPayload(header) : null;
      if (cross) return await crossChain(cross, request, req, res);
      const payment = parsePaymentHeader(header);
      // Full price for everyone; the holder price only if the wallet that signed holds enough tokens.
      const underFull = payment.authorization.value < options.price.amount;
      const effective = underFull && discountPrice && (await holds(payment.authorization.from)) ? discountPrice : options.price;
      await verifyOffChain(payment, effective, now());

      waiting++;
      const received = Date.now();
      try {
        const { settled, result } = await inSlot(async () => {
          const started = Date.now();
          // Prepare first: a contract that cannot be scanned is refused before any money moves.
          let prepared: Prepared;
          try {
            prepared = await prepare(request);
          } catch (error) {
            if (error instanceof PrepareError) {
              // The reason code only: the compiler's message can quote the source.
              count("refused");
              log(`refused before payment: reason=${error.reason} chars=${request.source.length}`);
              throw new HttpError(400, `${error.message} (nothing was charged)`, error.reason);
            }
            throw error;
          }
          const settled = await options.settle(payment);
          const result = await scan(prepared);
          const repaired = prepared.notes.some((note) => /line breaks|code fences/.test(note));
          count("paid-scan");
          if (result.found) count("found");
          log(`scan found=${result.found} tried=${result.tried} chars=${request.source.length}${repaired ? " repaired=source" : ""} waitedMs=${started - received} scanMs=${Date.now() - started}`);
          return { settled, result };
        });
        res.setHeader("PAYMENT-RESPONSE", encodeHeader(settled));
        res.setHeader("X-PAYMENT-RESPONSE", encodeHeader(settled));
        return send(res, 200, { ...result, payment: settled });
      } finally {
        waiting--;
      }
    } catch (error) {
      if (error instanceof PaymentError) {
        log(`payment refused: ${error.reason}`);
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(req402, error.message)));
        return send(res, 402, { ...paymentRequired(req402, error.message), reason: error.reason });
      }
      if (error instanceof HttpError) {
        if (error.status !== 400 || !error.message.includes("nothing was charged")) log(`refused ${error.status}: ${error.logReason ? `reason=${error.logReason}` : error.message.slice(0, 120)}`);
        return send(res, error.status, withNextStep({ error: error.message, ...(error.logReason ? { kind: error.logReason } : {}) }, "source"));
      }
      console.error("scan failed:", (error as Error).message.slice(0, 300)); // never the source
      send(res, 500, { error: "the scan failed after payment; contact us with your payment transaction" });
    }
  });
}

/** The usage event for a known integration's X-Enclaus-Client tag (<client>/<version>), or null. */
const INTEGRATIONS: Record<string, UsageEvent> = { "aeon-pack": "aeon-pack-scan", mortise: "mortise-scan" };
export function integrationEvent(tag: string | undefined): UsageEvent | null {
  const match = /^([a-z][a-z-]{0,30})\/[0-9][0-9A-Za-z.-]{0,20}$/.exec(tag?.trim() ?? "");
  return match ? (INTEGRATIONS[match[1]!] ?? null) : null;
}

function header1(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The caller's IP for the per-IP free quota: CF-Connecting-IP, which Cloudflare sets and a caller cannot
 *  (unlike X-Forwarded-For, whose first entry the caller controls). Trusted only because the port is bound
 *  to the Cloudflare tunnel and not open; without the header (local runs) the socket address is used. */
function callerIp(req: IncomingMessage): string {
  return header1(req, "cf-connecting-ip")?.trim() || req.socket.remoteAddress || "unknown";
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

/** No body at all, or an empty JSON object: what a directory's unpaid probe sends. */
function isEmptyBody(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  try {
    const value = JSON.parse(trimmed);
    return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
  } catch {
    return false;
  }
}

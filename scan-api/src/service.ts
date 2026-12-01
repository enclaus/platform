// Kestrel's paid scan API. Node's own http module, no framework.
//
//   GET  /v1                 what this is, the price, the limits (free)
//   GET  /.well-known/x402   machine-readable description of the paid endpoint (free)
//   POST /v1/scan            { source, scenarioEth?, condition? } -> Kestrel's search result (paid, x402)
//                            Forgiving: no Scenario is fine (one is written), no or bad condition is fine
//                            (the likely ones are checked too), no ETH gets a 10 ETH scenario.
//
// Order of work for a scan: check the request (a bad request is never charged), check the queue
// (a full queue is never charged), check the payment, prepare the scan (compile; a contract that
// cannot be scanned is never charged), settle the payment on chain, then run the search.
// One scan at a time: each one compiles and starts local chains, and the host is small.
// The contract source is kept in memory for the scan only: it is never written to disk by this
// service or logged. (The runner compiles it in a temporary folder that is deleted afterwards.)

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Address, isAddress } from "viem";
import { type Condition, validateCondition } from "@enclaus/core";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { PrepareError, type Prepared, prepareScan } from "./prepare.ts";
import { type Payment, PaymentError, type PriceConfig, type SettleResult, encodeHeader, parsePaymentHeader, paymentRequired, requirements, verifyOffChain } from "./x402.ts";

export const VERSION = "0.1.0";
const MAX_BODY_BYTES = 200_000;
/** Scans held at once (running + queued). Agents and evaluations send several requests together. */
const DEFAULT_MAX_WAITING = 10;
/** Scans that run side by side (each compiles and runs anvil; the server has 2 CPUs). */
const DEFAULT_CONCURRENT = 2;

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
  now?: () => bigint;
}

export interface ScanRequest {
  source: string;
  scenarioEth?: string;
  /** The caller's idea of "broken"; null when missing or malformed (then the likely ones are used). */
  condition: Condition | null;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Checks a scan request without charging anything. Forgiving about everything but the source. */
export function parseScanRequest(body: unknown): ScanRequest {
  const input = (body ?? {}) as Record<string, unknown>;
  // Agents name the field differently; accept the obvious aliases.
  const raw = [input.source, input.code, input.contract, input.solidity].find((value) => typeof value === "string" && value.trim().length > 0);
  if (typeof raw !== "string") throw new HttpError(400, "source is required: the Solidity code to scan (one file)");
  if (raw.length > 100_000) throw new HttpError(413, "source is limited to 100,000 characters");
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
  return { source: raw, scenarioEth, condition };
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
  let waiting = 0;
  // A small slot pool: at most `concurrent` jobs run, the rest wait in arrival order.
  let running = 0;
  const parked: Array<() => void> = [];
  async function inSlot<T>(work: () => Promise<T>): Promise<T> {
    if (running >= concurrent) await new Promise<void>((resolve) => parked.push(resolve));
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
    limits: { sourceCharacters: 100_000, candidates: maxCandidates, timeBudgetSeconds: timeBudgetMs / 1000, concurrent, waiting: maxWaiting },
    privacy: "The source is used in memory for the scan and never stored or logged. Scans run on our server, not in an enclave.",
    holderDiscount: options.discount
      ? { amount: options.discount.price.toString(), minTokens: options.discount.minTokens, token: options.discount.tokenSymbol, how: "Send header X-Payer: <your paying wallet> (or ?payer=) to get the holder price offer." }
      : null,
    docs: "https://enclaus.dev/docs/scan-api",
    relayer: options.relayer,
  });

  const prepare = options.prepare ?? prepareScan;

  async function scan(prepared: Prepared) {
    const result = await options.search({
      source: prepared.source,
      scenarioEth: prepared.scenarioEth,
      condition: prepared.conditions[0],
      conditions: prepared.conditions,
      maxCandidates,
      timeBudgetMs,
    });
    return {
      found: result.found,
      exploitSource: result.exploitSource ?? null,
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
    };
  }

  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && (path === "/v1" || path === "/")) return send(res, 200, info());
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, waiting });
      if (req.method === "GET" && path === "/.well-known/x402") {
        return send(res, 200, { x402Version: 2, resources: [{ method: "POST", url: scanUrl, description, accepts: [req402] }] });
      }
      if (path !== "/v1/scan") return send(res, 404, { error: "not found" });
      if (req.method !== "POST") return send(res, 405, { error: "use POST" });

      const request = parseScanRequest(await readJson(req));
      if (waiting >= maxWaiting) throw new HttpError(503, "busy: try again in a minute (nothing was charged)");

      const header = header1(req, "payment-signature") ?? header1(req, "x-payment");
      if (!header) {
        const hint = header1(req, "x-payer") ?? new URL(req.url ?? "/", "http://x").searchParams.get("payer") ?? undefined;
        const offer = req402Discount && (await holds(hint)) ? req402Discount : req402;
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(offer)));
        return send(res, 402, paymentRequired(offer, "payment required"));
      }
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
            if (error instanceof PrepareError) throw new HttpError(400, `${error.message} (nothing was charged)`);
            throw error;
          }
          const settled = await options.settle(payment);
          const result = await scan(prepared);
          log(`scan found=${result.found} tried=${result.tried} chars=${request.source.length} waitedMs=${started - received} scanMs=${Date.now() - started}`);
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
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(req402, error.message)));
        return send(res, 402, { ...paymentRequired(req402, error.message), reason: error.reason });
      }
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      console.error("scan failed:", (error as Error).message.slice(0, 300)); // never the source
      send(res, 500, { error: "the scan failed after payment; contact us with your payment transaction" });
    }
  });
}

function header1(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new HttpError(415, "send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

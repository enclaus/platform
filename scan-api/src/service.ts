// Kestrel's paid scan API. Node's own http module, no framework.
//
//   GET  /v1                 what this is, the price, the limits (free)
//   GET  /.well-known/x402   machine-readable description of the paid endpoint (free)
//   POST /v1/scan            { source, scenarioEth?, condition? } -> Kestrel's search result (paid, x402)
//
// Order of work for a scan: check the request (a bad request is never charged), check the queue
// (a full queue is never charged), check the payment, settle it on chain, then run the search.
// One scan at a time: each one compiles and starts local chains, and the host is small.
// The contract source is kept in memory for the scan only: it is never written to disk by this
// service or logged. (The runner compiles it in a temporary folder that is deleted afterwards.)

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Condition, validateCondition } from "@enclaus/core";
import type { SearchInput, SearchResult } from "@enclaus/kestrel";
import { type Payment, PaymentError, type PriceConfig, type SettleResult, encodeHeader, parsePaymentHeader, paymentRequired, requirements, verifyOffChain } from "./x402.ts";

export const VERSION = "0.1.0";
const MAX_BODY_BYTES = 200_000;
const MAX_WAITING = 2;

export interface ServiceOptions {
  price: PriceConfig;
  /** Public base URL, used in the payment requirements (e.g. https://kestrel.enclaus.dev). */
  publicUrl: string;
  search: (input: SearchInput) => Promise<SearchResult>;
  settle: (payment: Payment) => Promise<SettleResult>;
  relayer: string;
  maxCandidates?: number;
  timeBudgetMs?: number;
  now?: () => bigint;
}

export interface ScanRequest {
  source: string;
  scenarioEth: string;
  condition: Condition;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_CONDITION: Condition = { template: "funds-leave", asset: { kind: "eth" } };

/** Checks a scan request without charging anything. */
export function parseScanRequest(body: unknown): ScanRequest {
  const input = (body ?? {}) as { source?: unknown; scenarioEth?: unknown; condition?: unknown };
  if (typeof input.source !== "string" || input.source.trim().length === 0) throw new HttpError(400, "source is required: one Solidity file with a contract named Scenario");
  if (input.source.length > 100_000) throw new HttpError(413, "source is limited to 100,000 characters");
  if (!/\bcontract\s+Scenario\b/.test(input.source)) throw new HttpError(400, "source must define contract Scenario with function target() returning the contract to attack (see the docs)");
  const scenarioEth = input.scenarioEth === undefined ? "0" : String(input.scenarioEth);
  if (!/^\d{1,4}(\.\d{1,18})?$/.test(scenarioEth) || Number(scenarioEth) > 1000) throw new HttpError(400, "scenarioEth must be a decimal ETH amount up to 1000");
  const condition = (input.condition ?? DEFAULT_CONDITION) as Condition;
  try {
    validateCondition(condition);
  } catch (error) {
    throw new HttpError(400, `invalid condition: ${(error as Error).message}`);
  }
  return { source: input.source, scenarioEth, condition };
}

export function createScanService(options: ServiceOptions): Server {
  const now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  const maxCandidates = options.maxCandidates ?? 40;
  const timeBudgetMs = options.timeBudgetMs ?? 90_000;
  const scanUrl = `${options.publicUrl.replace(/\/$/, "")}/v1/scan`;
  const description = "Kestrel exploit scan: tries up to 40 candidate exploits against your Scenario contract and returns the first one that makes the condition true, checked twice on fresh chains.";
  const req402 = requirements(options.price, scanUrl, description);
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;

  const info = () => ({
    name: "Kestrel scan API",
    version: VERSION,
    endpoint: scanUrl,
    price: { amount: options.price.amount.toString(), asset: options.price.asset, symbol: "USDG", decimals: 6, network: req402.network },
    payment: "x402 exact scheme (EIP-3009 transferWithAuthorization), settled by this server. Charged per scan, found or not.",
    limits: { sourceCharacters: 100_000, candidates: maxCandidates, timeBudgetSeconds: timeBudgetMs / 1000, concurrent: 1, waiting: MAX_WAITING },
    privacy: "The source is used in memory for the scan and never stored or logged. Scans run on our server, not in an enclave.",
    docs: "https://enclaus.dev/docs/scan-api",
    relayer: options.relayer,
  });

  async function scan(request: ScanRequest) {
    const result = await options.search({ source: request.source, scenarioEth: request.scenarioEth, condition: request.condition, maxCandidates, timeBudgetMs });
    return {
      found: result.found,
      exploitSource: result.exploitSource ?? null,
      profile: result.profile ?? null,
      tried: result.tried,
      durationMs: result.durationMs,
      reason: result.reason ?? null,
      condition: request.condition,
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
      if (waiting >= MAX_WAITING) throw new HttpError(503, "busy: try again in a minute (nothing was charged)");

      const header = header1(req, "payment-signature") ?? header1(req, "x-payment");
      if (!header) {
        res.setHeader("PAYMENT-REQUIRED", encodeHeader(paymentRequired(req402)));
        return send(res, 402, paymentRequired(req402, "payment required"));
      }
      const payment = parsePaymentHeader(header);
      await verifyOffChain(payment, options.price, now());

      waiting++;
      const job = queue.then(async () => {
        const settled = await options.settle(payment);
        return { settled, result: await scan(request) };
      });
      queue = job.catch(() => undefined);
      try {
        const { settled, result } = await job;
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

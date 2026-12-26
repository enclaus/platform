// The arbiter's HTTP service. Node's own http module, no framework.
//
//   GET  /health        liveness
//   GET  /attestation   public keys + mode. In TDX mode also the Intel TDX quote whose report data
//                       binds these keys, dstack's event log and the deployed app-compose document.
//   POST /check         { taskId, attempt, worker?, terms: SealedBox, exploit: SealedBox }
//                       -> { verdict, signature, signer, pqSignature, details: SealedBox (to the requester) }
//                       pqSignature (0.6.0): ML-DSA-65 over the canonical verdict bytes, key in /attestation.
//                       `worker` (the submitting wallet) is signed into the verdict; /attest then only
//                       releases to an agreement that pays that wallet. Contest terms require it.
//
// Only one check runs at a time (each one starts two local chains and a compiler).
// Requests are size-capped, and error messages never echo task content.

import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Address, type Hex, getAddress, isAddress } from "viem";
import {
  type ArbiterMode,
  MAX_CONTEST_ATTEMPT,
  type AnySealedBox,
  SealError,
  TASK_ID,
  type TaskTerms,
  type Verdict,
  boxHashAny,
  commitmentOfTerms,
  openAnyText,
  reportDataOf,
  sealTo,
  signVerdictPq,
  validateTerms,
  verdictToJson,
  verdictTypedData,
} from "@enclaus/core";
import { type CheckInput, type Verdict as RunVerdict, checkTask } from "@enclaus/runner";
import type { EnclaveQuote } from "./enclave.ts";
import type { ArbiterKeys } from "./keys.ts";
import { SettlementError, type SettlementStore, settle } from "./settle.ts";

const MAX_BODY_BYTES = 1_000_000;
export const ARBITER_VERSION = "0.6.0";

export interface ServiceOptions {
  keys: ArbiterKeys;
  mode: ArbiterMode;
  /** The enclave's quote over these keys; required in TDX mode. */
  quote?: EnclaveQuote;
  /** RPC for fork-mode tasks (deployed contracts). Without it, fork tasks are refused. */
  rpcUrl?: string;
  /** Swappable for tests. */
  runCheck?: (input: CheckInput) => Promise<RunVerdict>;
  now?: () => bigint;
  /** Where condition-true verdicts are recorded for settlement. Without it, /attest is off. */
  settlements?: SettlementStore;
  /** Robinhood Chain RPC for settlement (attest + release). */
  chainRpcUrl?: string;
  /**
   * When set, /check and /attest need "Authorization: Bearer <token>", so only the app can make the
   * arbiter run checks or send transactions. /health and /attestation stay public.
   */
  accessToken?: string;
}

class HttpError extends Error {
  // A plain field, not a constructor parameter property: Node's type stripping cannot run those.
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createArbiterService(options: ServiceOptions): Server {
  const runCheck = options.runCheck ?? checkTask;
  const now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;

  if (options.mode === "TDX" && !options.quote) throw new Error("TDX mode needs the enclave quote");
  const attestation = () => ({
    mode: options.mode,
    version: ARBITER_VERSION,
    sealingPublicKey: options.keys.sealingPublicKey,
    // Format v2 (X-Wing, hybrid post-quantum) sealing key; new boxes are sealed to this one.
    sealingPublicKeyV2: options.keys.sealingV2.publicKey,
    sealingKeyIdV2: options.keys.sealingV2.keyId,
    signer: options.keys.signer.address,
    // ML-DSA-65 key for the post-quantum verdict signature (pqSignature in /check).
    verdictPublicKeyPq: options.keys.verdictPq.publicKey,
    // What the TDX quote's report data commits to (first 32 of its 64 bytes): all public keys, so none can be swapped.
    reportData: reportDataOf(options.keys.sealingPublicKey, options.keys.signer.address, options.keys.sealingV2.publicKey, options.keys.verdictPq.publicKey),
    quote: options.quote?.quote ?? null,
    eventLog: options.quote?.eventLog ?? null,
    appCompose: options.quote?.appCompose ?? null,
    composeHash: options.quote?.composeHash ?? null,
    appId: options.quote?.appId ?? null,
    note: options.mode === "SIMULATED" ? "SIMULATED: not running in an enclave. Do not seal real code to this key." : undefined,
  });

  async function check(body: unknown) {
    const request = body as { taskId?: unknown; attempt?: unknown; worker?: unknown; terms?: AnySealedBox; exploit?: AnySealedBox };
    const taskId = String(request.taskId ?? "");
    const attempt = Number(request.attempt);
    if (!TASK_ID.test(taskId)) throw new HttpError(400, "taskId is missing or invalid");
    if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_CONTEST_ATTEMPT) throw new HttpError(400, "attempt is out of range");
    if (request.worker !== undefined && (typeof request.worker !== "string" || !isAddress(request.worker))) throw new HttpError(400, "worker must be an address");
    const worker: Address | undefined = request.worker === undefined ? undefined : getAddress(request.worker as string);
    if (!request.terms || !request.exploit) throw new HttpError(400, "terms and exploit boxes are required");
    for (const box of [request.terms, request.exploit]) {
      const to = box.to?.toLowerCase();
      const ours = box.v === 2 ? options.keys.sealingV2.keyId : options.keys.sealingPublicKey;
      if (to !== ours) throw new HttpError(400, "a box is not sealed to this arbiter");
    }

    let terms: TaskTerms;
    let exploitSource: string;
    try {
      const keys = { v1: options.keys.sealingPrivateKey, v2: options.keys.sealingV2 };
      terms = JSON.parse(await openAnyText(request.terms, keys, `task-terms:${taskId}`));
      exploitSource = await openAnyText(request.exploit, keys, `exploit:${taskId}:${attempt}`);
    } catch (error) {
      if (error instanceof SealError) throw new HttpError(400, "cannot open a box: wrong key, wrong task or attempt, or the box was changed");
      throw new HttpError(400, "terms are not valid JSON");
    }
    try {
      validateTerms(terms, taskId);
    } catch (error) {
      throw new HttpError(400, `invalid terms: ${(error as Error).message}`);
    }
    if (terms.contest) {
      // Contests number attempts across every wallet, with no task-wide cap; the winner is the payee.
      if (!worker) throw new HttpError(400, "a contest check needs the submitting wallet (worker)");
    } else if (attempt > terms.maxAttempts) {
      throw new HttpError(400, "no attempts left for this task");
    }
    if (terms.target.kind === "fork" && !options.rpcUrl) throw new HttpError(503, "this arbiter has no RPC for deployed contracts");

    const target: CheckInput["target"] =
      terms.target.kind === "source"
        ? terms.target
        : { kind: "fork", rpcUrl: options.rpcUrl!, blockNumber: BigInt(terms.target.blockNumber), address: terms.target.address };
    const result = await runCheck({ target, condition: terms.condition, exploitSource });

    const verdict: Verdict = {
      taskId,
      attempt,
      outcome: result.outcome,
      termsHash: `0x${await boxHashAny(request.terms)}` as Hex,
      exploitHash: `0x${await boxHashAny(request.exploit)}` as Hex,
      commitment: commitmentOfTerms(terms),
      mode: options.mode,
      issuedAt: now(),
      ...(worker ? { worker } : {}),
    };
    const signature = await options.keys.signer.signTypedData(verdictTypedData(verdict));
    const pqSignature = signVerdictPq(verdict, options.keys.verdictPq.secretKey);
    // Remember true verdicts: /attest will only ever pay out for one of these.
    if (result.outcome === "condition-true" && options.settlements) {
      await options.settlements.put({ taskId, attempt, commitment: verdict.commitment, worker, verdictAt: new Date().toISOString() });
    }
    // The details (what happened in each run) go only to the requester, in the format of their key.
    const details = await sealTo(
      JSON.stringify({ message: result.message, durationMs: result.durationMs, runs: result.runs }, (_, value) => (typeof value === "bigint" ? value.toString() : value)),
      terms.requesterKey,
      `verdict:${taskId}:${attempt}`,
    );
    return { verdict: verdictToJson(verdict), signature, signer: options.keys.signer.address, pqSignature, details };
  }

  return createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, waiting });
      if (req.method === "GET" && req.url === "/attestation") return send(res, 200, attestation());
      if (req.method === "POST" && (req.url === "/attest" || req.url === "/check") && !authorized(req, options.accessToken)) {
        return send(res, 401, { error: "missing or wrong access token" });
      }
      if (req.method === "POST" && req.url === "/attest") {
        if (!options.settlements || !options.chainRpcUrl) return send(res, 503, { error: "settlement is not configured on this arbiter" });
        const body = (await readJson(req)) as { taskId?: string; attempt?: number; agreementId?: string; lockTxHash?: string };
        if (!TASK_ID.test(body.taskId ?? "") || !Number.isInteger(body.attempt) || !/^\d+$/.test(body.agreementId ?? "") || !/^0x[0-9a-fA-F]{64}$/.test(body.lockTxHash ?? "")) {
          return send(res, 400, { error: "taskId, attempt, agreementId and lockTxHash are required" });
        }
        const job = queue.then(() => settle({ taskId: body.taskId!, attempt: body.attempt!, agreementId: body.agreementId!, lockTxHash: body.lockTxHash as Hex }, options.settlements!, options.keys.signer, options.chainRpcUrl!));
        queue = job.catch(() => undefined);
        try {
          return send(res, 200, await job);
        } catch (error) {
          if (error instanceof SettlementError) return send(res, error.status, { error: error.message });
          throw error;
        }
      }
      if (req.method === "POST" && req.url === "/check") {
        const body = await readJson(req);
        waiting++;
        const job = queue.then(() => check(body));
        queue = job.catch(() => undefined);
        try {
          return send(res, 200, await job);
        } finally {
          waiting--;
        }
      }
      send(res, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      console.error("check failed:", (error as Error).message); // message only, never task content
      send(res, 500, { error: "internal error" });
    }
  });
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const given = Buffer.from(String(req.headers.authorization ?? ""));
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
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

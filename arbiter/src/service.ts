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
//   POST /deliver       { taskId, attempt, terms: SealedBox, exploit: SealedBox }   (0.7.0)
//                       -> { exploit: SealedBox (to the requester) }
//   POST /retest        { taskId, attempt, number, terms, exploit, fix: SealedBox }   (0.7.0)
//                       -> { retest, signature, signer, pqSignature, details: SealedBox (to the requester) }
//                       Runs the paid exploit against the fixed source (packages/runner retestTask).
//                       Both only for terms with deliverExploit, after the worker's release succeeded, and
//                       only with the very boxes that were judged (docs/plan-retest.md).
//
// Only one check runs at a time (each one starts two local chains and a compiler).
// Requests are size-capped, and error messages never echo task content.

import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Address, type Hex, getAddress, isAddress } from "viem";
import {
  type ArbiterMode,
  type FixSubmission,
  MAX_RETEST_NUMBER,
  type Retest,
  MAX_CONTEST_ATTEMPT,
  type AnySealedBox,
  SealError,
  TASK_ID,
  type TaskTerms,
  type Verdict,
  boxHashAny,
  commitmentOfTerms,
  fixCommitment,
  openAnyText,
  reportDataOf,
  retestToJson,
  retestTypedData,
  sealTo,
  signRetestPq,
  signVerdictPq,
  validateFix,
  validateTerms,
  verdictToJson,
  verdictTypedData,
} from "@enclaus/core";
import { type CheckInput, type RetestInput, type RetestReport, type Verdict as RunVerdict, checkTask, retestTask } from "@enclaus/runner";
import type { EnclaveQuote } from "./enclave.ts";
import type { ArbiterKeys } from "./keys.ts";
import { SettlementError, type SettlementStore, settle } from "./settle.ts";

const MAX_BODY_BYTES = 1_000_000;
/** A retest carries a third box: the fixed source, up to 200,000 characters, hex-encoded. */
const MAX_RETEST_BODY_BYTES = 1_500_000;
export const ARBITER_VERSION = "0.7.0";

export interface ServiceOptions {
  keys: ArbiterKeys;
  mode: ArbiterMode;
  /** The enclave's quote over these keys; required in TDX mode. */
  quote?: EnclaveQuote;
  /** RPC for fork-mode tasks (deployed contracts). Without it, fork tasks are refused. */
  rpcUrl?: string;
  /** Swappable for tests. */
  runCheck?: (input: CheckInput) => Promise<RunVerdict>;
  runRetest?: (input: RetestInput) => Promise<RetestReport>;
  now?: () => bigint;
  /** Where condition-true verdicts are recorded for settlement. Without it, /attest is off. */
  settlements?: SettlementStore;
  /** Robinhood Chain RPC for settlement (attest + release). */
  chainRpcUrl?: string;
  /**
   * When set, every POST needs "Authorization: Bearer <token>", so only the app can make the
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
  const runRetest = options.runRetest ?? retestTask;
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
    // Without the wallet in the record, any payee could be paid, so a requester could pay itself to get the exploit.
    if (terms.deliverExploit && !worker) throw new HttpError(400, "a task that hands over its exploit needs the submitting wallet (worker)");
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
    // Once a payment has started its record is kept: checking the same attempt again must not erase the
    // transaction hashes, or swap in another exploit as the paid one.
    if (result.outcome === "condition-true" && options.settlements && options.settlements.get(taskId, attempt)?.agreementId === undefined) {
      await options.settlements.put({ taskId, attempt, commitment: verdict.commitment, worker, termsHash: verdict.termsHash, exploitHash: verdict.exploitHash, verdictAt: new Date().toISOString() });
    }
    // The details (what happened in each run) go only to the requester, in the format of their key.
    const details = await sealTo(
      JSON.stringify({ message: result.message, durationMs: result.durationMs, runs: result.runs }, (_, value) => (typeof value === "bigint" ? value.toString() : value)),
      terms.requesterKey,
      `verdict:${taskId}:${attempt}`,
    );
    return { verdict: verdictToJson(verdict), signature, signer: options.keys.signer.address, pqSignature, details };
  }

  /**
   * Opens a paid task's boxes for /deliver and /retest. The exploit is the worker's work until it is paid
   * for, so every condition is checked here, against this arbiter's own settlement record.
   * Retests need the same conditions: a "fixed" contract is written by the requester and sees every call
   * the exploit makes to it, so running one already shows them part of the exploit.
   */
  async function openPaid(request: { taskId?: unknown; attempt?: unknown; terms?: AnySealedBox; exploit?: AnySealedBox }) {
    const taskId = String(request.taskId ?? "");
    const attempt = Number(request.attempt);
    if (!TASK_ID.test(taskId) || !Number.isInteger(attempt) || attempt < 1) throw new HttpError(400, "taskId and attempt are required");
    if (!request.terms || !request.exploit) throw new HttpError(400, "terms and exploit boxes are required");
    if (!options.settlements) throw new HttpError(503, "settlement is not configured on this arbiter");
    const record = options.settlements.get(taskId, attempt);
    if (!record) throw new HttpError(404, "no condition-true verdict from this arbiter for that task and attempt");
    if (!record.releaseTx) throw new HttpError(409, "the worker has not been paid yet");
    if (!record.termsHash || !record.exploitHash) throw new HttpError(409, "this task was judged before exploits could be delivered");
    const termsHash = `0x${await boxHashAny(request.terms)}` as Hex;
    const exploitHash = `0x${await boxHashAny(request.exploit)}` as Hex;
    if (termsHash !== record.termsHash || exploitHash !== record.exploitHash) throw new HttpError(400, "these are not the boxes this arbiter judged");
    const terms = JSON.parse(await openBox(request.terms, `task-terms:${taskId}`)) as TaskTerms;
    if (terms.deliverExploit !== true) throw new HttpError(403, "this task does not hand over its exploit");
    return { taskId, attempt, terms, termsHash, exploitHash, exploitSource: await openBox(request.exploit, `exploit:${taskId}:${attempt}`) };
  }

  async function openBox(box: AnySealedBox, context: string): Promise<string> {
    try {
      return await openAnyText(box, { v1: options.keys.sealingPrivateKey, v2: options.keys.sealingV2 }, context);
    } catch {
      throw new HttpError(400, "cannot open a box: wrong key, wrong task or number, or the box was changed");
    }
  }

  async function deliver(body: unknown) {
    const paid = await openPaid(body as Parameters<typeof openPaid>[0]);
    return { exploit: await sealTo(paid.exploitSource, paid.terms.requesterKey, `delivered-exploit:${paid.taskId}:${paid.attempt}`) };
  }

  async function retest(body: unknown) {
    const request = body as Parameters<typeof openPaid>[0] & { number?: unknown; fix?: AnySealedBox };
    const number = Number(request.number);
    if (!Number.isInteger(number) || number < 1 || number > MAX_RETEST_NUMBER) throw new HttpError(400, "number is out of range");
    if (!request.fix) throw new HttpError(400, "the fix box is required");
    const paid = await openPaid(request);
    const { taskId, attempt, terms } = paid;
    if (terms.target.kind !== "source") throw new HttpError(400, "retests are for tasks with a source, not deployed contracts");

    const opened = await openBox(request.fix, `fix:${taskId}:${number}`);
    let fix: FixSubmission;
    try {
      fix = JSON.parse(opened) as FixSubmission;
      validateFix(fix);
    } catch (error) {
      // A JSON error quotes the text it failed on, so only our own messages are passed on.
      throw new HttpError(400, error instanceof TypeError ? `invalid fix: ${error.message}` : "the fix is not valid JSON");
    }

    // The setup and the condition come from the sealed terms, never from the request.
    const report = await runRetest({ original: terms.target.source, fixed: fix.source, scenarioEth: terms.target.scenarioEth, condition: terms.condition, exploitSource: paid.exploitSource });
    const result: Retest = {
      taskId,
      attempt,
      number,
      result: report.result,
      termsHash: paid.termsHash,
      exploitHash: paid.exploitHash,
      fixHash: `0x${await boxHashAny(request.fix)}` as Hex,
      fixCommitment: fixCommitment(fix.source, fix.salt),
      mode: options.mode,
      issuedAt: now(),
    };
    // The salt goes back with the details, so the requester can later show which code was tested.
    return {
      retest: retestToJson(result),
      signature: await options.keys.signer.signTypedData(retestTypedData(result)),
      signer: options.keys.signer.address,
      pqSignature: signRetestPq(result, options.keys.verdictPq.secretKey),
      details: await sealTo(JSON.stringify({ message: report.message, changes: report.changes, fixSalt: fix.salt }), terms.requesterKey, `retest:${taskId}:${number}`),
    };
  }

  /** One job at a time, in order: checks, retests and settlements share the machine. */
  async function queued<T>(work: () => Promise<T>): Promise<T> {
    waiting++;
    const job = queue.then(work);
    queue = job.catch(() => undefined);
    try {
      return await job;
    } finally {
      waiting--;
    }
  }

  return createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, waiting });
      if (req.method === "GET" && req.url === "/attestation") return send(res, 200, attestation());
      if (req.method === "POST" && ["/attest", "/check", "/deliver", "/retest"].includes(req.url ?? "") && !authorized(req, options.accessToken)) {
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
        return send(res, 200, await queued(() => check(body)));
      }
      if (req.method === "POST" && req.url === "/deliver") return send(res, 200, await deliver(await readJson(req)));
      if (req.method === "POST" && req.url === "/retest") {
        const body = await readJson(req, MAX_RETEST_BODY_BYTES);
        return send(res, 200, await queued(() => retest(body)));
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

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new HttpError(415, "send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

// Kestrel as a worker on the Enclaus app: one wallet, run in a loop.
//
// Each tick:
//   1. Sign in (Sign-In with Ethereum) if the session is missing or expired.
//   2. Tasks it holds:
//        working  -> open the terms sealed to it, search locally, and submit only an exploit the
//                    local check confirmed (a failed search costs no attempt). Gives up otherwise.
//        checking -> ask the app to retry a pending payment (harmless if there is none).
//   3. Open tasks: request new ones while it holds fewer than `maxOpenRequests` requests. Workers
//      cannot see the sealed terms before the requester approves them, so requests are blind.
// What it already did lives in a small state file, so a restart neither re-requests nor re-searches.

import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Address, PrivateKeyAccount } from "viem";
import { type AnySealedBox, type KeyPair, type TaskTerms, type XWingKeyPair, findOwnBox, openAnyText, sealTo, sealingKeyFromSignature, sealingKeyMessage, sealingKeyV2FromSignature, sealingKeyV3FromSignature, signInMessage } from "@enclaus/core";

/** v1 and v2 come from the signature alone (kept to open older boxes); v3 also needs the local secret. */
type SealingKeys = { v1: KeyPair; v2: XWingKeyPair; v3: XWingKeyPair | null };
import { type SearchInput, type SearchResult, searchExploit } from "./search.ts";
import { DeployedLookupError, surfaceByAddress } from "./deployed.ts";

export interface PublicTask {
  id: string;
  state: string;
  requester: string;
  worker: string | null;
  bountyUsdg: string;
  attemptsUsed: number;
  maxAttempts: number;
  summary: string;
}

export interface AgentState {
  requested: string[];
  submitted: Record<string, { attempt: number; outcome: string; at: string }>;
  gaveUp: Record<string, string>;
}

export interface AgentOptions {
  baseUrl: string;
  account: PrivateKeyAccount;
  stateFile: string;
  /** Requests waiting for approval at once (default 3). */
  maxOpenRequests?: number;
  /** Candidates per search (default 40). */
  maxCandidates?: number;
  /** RPC for deployed-contract (fork) tasks. Without it, fork tasks are skipped. */
  forkRpcUrl?: string;
  /** Blockscout API key to read a deployed contract's ABI (else SCAN_BLOCKSCOUT_API_KEY). */
  blockscoutKey?: string;
  /**
   * The local secret (32 bytes) mixed into the agent's v3 sealing key (agent-cli: .data/sealing-secret.txt).
   * Without it the agent still works tasks sealed to its older key but requests no new ones.
   */
  sealingSecret?: Uint8Array;
  log?: (line: string) => void;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  search?: (input: SearchInput) => Promise<SearchResult>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class KestrelAgent {
  private options: Required<Omit<AgentOptions, "fetchImpl" | "search" | "log" | "forkRpcUrl" | "blockscoutKey" | "sealingSecret">> & Pick<AgentOptions, "log" | "forkRpcUrl" | "blockscoutKey" | "sealingSecret">;
  private fetchImpl: typeof fetch;
  private search: (input: SearchInput) => Promise<SearchResult>;
  private cookie: string | null = null;
  private keys: SealingKeys | null = null;
  state: AgentState;

  constructor(options: AgentOptions) {
    this.options = { maxOpenRequests: 3, maxCandidates: 40, ...options };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.search = options.search ?? searchExploit;
    this.state = existsSync(options.stateFile) ? JSON.parse(readFileSync(options.stateFile, "utf8")) : { requested: [], submitted: {}, gaveUp: {} };
  }

  get address(): Address {
    return this.options.account.address;
  }

  private log(line: string) {
    this.options.log?.(line);
  }

  private async saveState() {
    await mkdir(path.dirname(this.options.stateFile), { recursive: true });
    await writeFile(`${this.options.stateFile}.tmp`, JSON.stringify(this.state, null, 2));
    await rename(`${this.options.stateFile}.tmp`, this.options.stateFile);
  }

  /** The sealing key: same derivation as the browser, so the wallet's owner can open the same boxes there. */
  async sealingKey(): Promise<KeyPair> {
    return (await this.sealingKeys()).v1;
  }

  /** The sealing keys from the one signature: v1 (X25519), v2 (X-Wing) and, with the local secret, v3 (X-Wing). */
  async sealingKeys(): Promise<SealingKeys> {
    if (!this.keys) {
      const signature = await this.options.account.signMessage({ message: sealingKeyMessage(this.address) });
      const secret = this.options.sealingSecret;
      this.keys = { v1: await sealingKeyFromSignature(signature), v2: await sealingKeyV2FromSignature(signature), v3: secret ? await sealingKeyV3FromSignature(signature, secret) : null };
    }
    return this.keys;
  }

  private async signIn() {
    const base = this.options.baseUrl;
    const nonceResponse = await this.fetchImpl(`${base}/api/auth/nonce`, { cache: "no-store" });
    const nonceCookie = cookieFrom(nonceResponse, "enclaus_nonce");
    const { nonce } = (await nonceResponse.json()) as { nonce: string };
    const message = signInMessage({ address: this.address, domain: new URL(base).host, uri: `${base}/app`, nonce, issuedAt: new Date() });
    const signature = await this.options.account.signMessage({ message });
    const response = await this.fetchImpl(`${base}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(nonceCookie ? { cookie: nonceCookie } : {}) },
      body: JSON.stringify({ message, signature }),
    });
    if (!response.ok) throw new HttpError(response.status, `sign-in failed: ${((await response.json().catch(() => ({}))) as { error?: string }).error ?? response.status}`);
    this.cookie = cookieFrom(response, "enclaus_session");
    if (!this.cookie) throw new Error("sign-in returned no session cookie");
  }

  /** Calls the app's API, signing in first and once more if the session expired. */
  private async api<T>(route: string, body?: unknown, retried = false): Promise<T> {
    if (!this.cookie) await this.signIn();
    const response = await this.fetchImpl(`${this.options.baseUrl}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie: this.cookie! },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401 && !retried) {
      this.cookie = null;
      return this.api(route, body, true);
    }
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new HttpError(response.status, data.error ?? `HTTP ${response.status}`);
    return data;
  }

  /** The tasks this agent requested or works on, newest first (as the app lists them). */
  async workTasks(): Promise<PublicTask[]> {
    return (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=work")).tasks;
  }

  /** One pass. Returns what it did, one line per action. */
  async tick(): Promise<string[]> {
    const done: string[] = [];
    const note = (line: string) => {
      done.push(line);
      this.log(line);
    };
    const key = await this.sealingKeys();
    const mine = (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=work")).tasks;

    for (const task of mine) {
      if (task.state === "working") await this.work(task, key, note);
      if (task.state === "checking") {
        const result = await this.api<{ pending?: string }>(`/api/tasks/${task.id}/settle`, {}).catch((error: Error) => ({ pending: error.message }));
        note(`${task.id}: payment ${result.pending ? `still pending (${result.pending})` : "sent"}`);
      }
    }

    const waiting = mine.filter((task) => task.state === "requested").length;
    let free = this.options.maxOpenRequests - waiting;
    // A request hands the requester our key to seal the terms to: v3 only, never the signature-only v2 key.
    if (free > 0 && !key.v3) note("not requesting new tasks: no sealing secret (sealingSecret option)");
    if (free > 0 && key.v3) {
      const open = (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=open")).tasks;
      for (const task of open) {
        if (free <= 0) break;
        if (task.requester.toLowerCase() === this.address.toLowerCase() || this.state.requested.includes(task.id)) continue;
        try {
          await this.api(`/api/tasks/${task.id}/request`, { workerKey: key.v1.publicKey, workerKeyV2: key.v3.publicKey });
          note(`${task.id}: requested (${task.bountyUsdg} USDG, "${task.summary}")`);
          free--;
        } catch (error) {
          note(`${task.id}: request refused (${(error as Error).message})`);
        }
        this.state.requested.push(task.id); // never ask twice, even if refused
        await this.saveState();
      }
    }
    return done;
  }

  private async work(task: PublicTask, key: SealingKeys, note: (line: string) => void) {
    const attempt = task.attemptsUsed + 1;
    if (this.state.gaveUp[task.id] || this.state.submitted[`${task.id}:${attempt}`]) return;
    const detail = await this.api<{ boxes: { terms?: AnySealedBox[] } }>(`/api/tasks/${task.id}`);
    const box = findOwnBox(detail.boxes.terms, key);
    if (!box) return this.giveUp(task.id, "no terms sealed to this agent's key", note);
    const terms = JSON.parse(await openAnyText(box, key, `task-terms:${task.id}`)) as TaskTerms;
    note(`${task.id}: searching (attempt ${attempt} of ${task.maxAttempts})`);
    let result: SearchResult;
    if (terms.target.kind === "fork") {
      if (!this.options.forkRpcUrl) return this.giveUp(task.id, "this worker has no RPC for deployed-contract (fork) tasks", note);
      let surface;
      try {
        ({ surface } = await surfaceByAddress(terms.target.address, { blockscoutKey: this.options.blockscoutKey, fetchImpl: this.fetchImpl }));
      } catch (error) {
        if (error instanceof DeployedLookupError) return this.giveUp(task.id, error.message, note);
        throw error;
      }
      result = await this.search({ surface, forkTarget: { rpcUrl: this.options.forkRpcUrl, blockNumber: BigInt(terms.target.blockNumber), address: terms.target.address }, condition: terms.condition, maxCandidates: this.options.maxCandidates });
    } else {
      result = await this.search({ source: terms.target.source, scenarioEth: terms.target.scenarioEth, condition: terms.condition, maxCandidates: this.options.maxCandidates });
    }
    if (!result.found) return this.giveUp(task.id, `no exploit found after ${result.tried} candidates: ${result.reason}`, note);

    const arbiter = await this.api<{ sealingPublicKey: string; sealingPublicKeyV2?: string | null }>("/api/arbiter");
    const exploit = await sealTo(result.exploitSource!, arbiter.sealingPublicKeyV2 ?? arbiter.sealingPublicKey, `exploit:${task.id}:${attempt}`);
    let submitted: { verdict: { outcome: string }; pending?: string };
    try {
      submitted = await this.api(`/api/tasks/${task.id}/submit`, { exploit });
    } catch (error) {
      // 503: the arbiter's enclave is starting (or briefly unreachable). Nothing was used; the next pass submits again.
      if (error instanceof HttpError && error.status === 503) return note(`${task.id}: arbiter not ready (${error.message}), will submit again`);
      throw error;
    }
    this.state.submitted[`${task.id}:${attempt}`] = { attempt, outcome: submitted.verdict.outcome, at: new Date().toISOString() };
    await this.saveState();
    note(`${task.id}: submitted, verdict ${submitted.verdict.outcome}${submitted.pending ? `, payment pending (${submitted.pending})` : ""}`);
    // The local check is the arbiter's own code, so a miss here means something differs (a changed
    // target or a different arbiter). Never spend more attempts on the same idea.
    if (submitted.verdict.outcome !== "condition-true") await this.giveUp(task.id, `arbiter said ${submitted.verdict.outcome} although the local check passed`, note);
  }

  private async giveUp(id: string, reason: string, note: (line: string) => void) {
    this.state.gaveUp[id] = reason;
    await this.saveState();
    note(`${id}: gave up (${reason})`);
  }
}

function cookieFrom(response: Response, name: string): string | null {
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`)) ?? null;
}

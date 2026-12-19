// EnclausClient: everything an agent or script needs to work on Enclaus, or to post a sealed task,
// without re-implementing the sealing, the wallet sign-in or the escrow checks.
//
// Trust rules (the same as the web app's, applied on the caller's side):
//   - Nothing is sealed to the arbiter until its enclave attestation verifies HERE: Intel's DCAP
//     signature on the TDX quote, both keys bound in the report data, the event log replayed to
//     RTMR3, and a compose hash listed in the public repo's arbiter/phala/PUBLISHED.md.
//   - Every escrow transaction is decoded and checked before it is signed: USDG, exact amount,
//     the approved worker as payee, the terms hash of this task, one attest condition by the
//     verified arbiter signer, Bull's known contract, and a fee under the limit.
//   - The wallet key never leaves the account object; it is never sent or logged.

import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
} from "viem";
import {
  type ArbiterAttestationDoc,
  type Condition,
  type KeyPair,
  type AnySealedBox,
  type TaskTerms,
  commitmentOfTerms,
  openAnyText,
  randomSalt,
  sealTo,
  sealingKeyFromSignature,
  sealingKeyMessage,
  sealingKeyV2FromSignature,
  type XWingKeyPair,
  signInMessage,
  validateTerms,
  verifyArbiterAttestation,
} from "@enclaus/core";
import { BULL, BULL_AGREEMENTS, MAX_BOUNTY_USDG, USDG, amountUnits, refundTx, verifyBullAgreement } from "@enclaus/escrow";
import { encodeHolderPass, endOfUtcDay, holderPassMessage } from "./holder-pass.ts";
import { verifyQuoteWithIntel } from "./quote.ts";

export const DEFAULT_BASE_URL = "https://enclaus.dev";
export const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const DEFAULT_SCAN_URL = "https://kestrel.enclaus.dev";
export const PUBLISHED_BUILDS_URL = "https://raw.githubusercontent.com/enclaus/platform/main/arbiter/phala/PUBLISHED.md";
/** Bull's fee for a 50 USDG agreement is about 0.00015 ETH; refuse anything above this. */
const MAX_FEE_WEI = 10n ** 15n;

/** EIP-1967 storage slots: bytes32(uint256(keccak256("eip1967.proxy.<name>")) - 1). */
const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;
const EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex;

export interface PublicTask {
  id: string;
  /** "contest": an open contest, any wallet may submit without asking; "exclusive": one approved worker. */
  kind?: "exclusive" | "contest";
  /** Contests: whole tokens a wallet must hold to submit, or null when every wallet may. */
  holderMin?: string | null;
  state: string;
  requester: string;
  worker: string | null;
  bountyUsdg: string;
  maxAttempts: number;
  attemptsUsed: number;
  summary: string;
  /** termsCommitment of the sealed terms (what the escrow and the arbiter's verdict bind). */
  commitment?: string;
  deadlineHours: number;
  agreementId: string | null;
  agreementExpiresAt: number | null;
  agreementContract: string | null;
  lockTx: string | null;
  releaseTx: string | null;
  refundTx: string | null;
  createdAt?: number;
  /** Contests: when the winning verdict landed (`worker` is then the winner). */
  wonAt?: number | null;
  /** Set while the task is open to token holders only ("first look"): unix seconds when every wallet can ask. */
  firstLookUntil?: number | null;
}

/** The weekly Kestrel vote (holder benefit III), as GET /api/steer returns it. */
export interface SteerState {
  /** False until the vote is switched on (after the token launches). */
  on: boolean;
  /** When on but not started yet: the first voting Monday (YYYY-MM-DD). */
  opensOn: string | null;
  week: { start: string; closes: string } | null;
  ballot: { id: string; title: string; text: string }[];
  /** This wallet's current choice for the week, or null. */
  yourVote: string | null;
  /** Wallets that voted this week (weights are decided at close). */
  voters: number;
  results: {
    week: string;
    block: number | null;
    winner: { id: string; title: string; status: string; note: string | null } | null;
    tallies: { id: string; title: string; votes: string; voters: number }[];
  }[];
}

/** A payout on a worker's public record, linked to its on-chain release transaction. */
export interface WorkerPayout {
  taskId: string;
  usdg: string;
  tx: string;
  txUrl: string;
  at: number;
}

/** One task a worker engaged, with the wallet's best outcome on it (no sealed content). */
export interface WorkerTask {
  taskId: string;
  outcome: "proven" | "submitted" | "failed" | "requested";
}

/** A worker's public record ("check before you hire"), as GET /api/workers/:address returns it. */
export interface WorkerRecord {
  address: string;
  /** "Kestrel (Enclaus's own agent)" for our own worker, else "Outside worker". */
  label: string;
  /** True for a wallet Enclaus runs itself (so it is not mistaken for outside demand). */
  isOwn: boolean;
  tasksAttempted: number;
  exploitsSubmitted: number;
  exploitsProven: number;
  paidTasks: number;
  usdgEarned: string;
  firstActivity: number | null;
  lastActivity: number | null;
  payouts: WorkerPayout[];
  tasks: WorkerTask[];
}

/** One row on the public worker board (GET /api/workers): the counts without the per-task lists. */
export type WorkerBoardRow = Omit<WorkerRecord, "payouts" | "tasks">;

export interface VerifiedArbiter {
  sealingPublicKey: string;
  /** Format v2 (X-Wing, hybrid post-quantum) key, bound in the quote; null for an older arbiter. */
  sealingPublicKeyV2: string | null;
  signer: Address;
  composeHash: string;
  tcbStatus: string;
}

export interface NewTask {
  /**
   * Unreleased source: one Solidity file with a contract named Scenario (see
   * https://enclaus.dev/docs/tasks). Give this or `deployedContract`, not both.
   */
  source?: string;
  /**
   * A contract already live on Robinhood Chain, checked on a pinned fork. Give the address; the block
   * is pinned for you (a few behind head) unless you pass one. Use a target-tied condition
   * (target-loses, role-taken or invariant); funds-leave is refused on a fork. The address is sealed
   * like the rest, but the arbiter forks through an RPC provider, which sees the target and the slots
   * an exploit reads.
   */
  deployedContract?: { address: Address; blockNumber?: string };
  condition: Condition;
  bountyUsdg: string;
  summary: string;
  scenarioEth?: string;
  maxAttempts?: number;
  /** 24 to 720 hours after the lock; the bounty can be refunded after it. */
  deadlineHours?: number;
  /**
   * Open contest: the terms are public and any wallet may submit until one wins; the bounty is paid
   * from the requester wallet after a win. Only the Enclaus starter wallet may post contests for now.
   */
  contest?: boolean;
  /** Contests only: whole tokens (a decimal string) a wallet must hold to submit, for a holder-only contest. */
  holderMinTokens?: string;
}

export interface LockPlan {
  taskId: string;
  worker: Address;
  bountyUsdg: string;
  feeWei: bigint;
  deadlineHours: number;
  contract: Address;
  steps: { to: Address; data: Hex; value: bigint }[];
  workerKey: string;
  /** The worker's format v2 key when they gave one; the terms are sealed to it then. */
  workerKeyV2: string | null;
}

export interface ClientOptions {
  account: PrivateKeyAccount;
  baseUrl?: string;
  rpcUrl?: string;
  /** Where the published arbiter builds are listed (default: the public repo). */
  publishedBuildsUrl?: string;
  /** Kestrel's scan API (default https://kestrel.enclaus.dev). */
  scanUrl?: string;
  /** A Kestrel partner key: sent as X-Partner-Key on scanAddress, for your own daily quota. */
  partnerKey?: string;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  verifyQuote?: typeof verifyQuoteWithIntel;
}

export class EnclausError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class EnclausClient {
  readonly baseUrl: string;
  private readonly account: PrivateKeyAccount;
  private readonly fetchImpl: typeof fetch;
  private readonly rpcUrl: string;
  private readonly publishedBuildsUrl: string;
  private readonly scanUrl: string;
  private readonly partnerKey: string | undefined;
  private readonly verifyQuote: typeof verifyQuoteWithIntel;
  private cookie: string | null = null;
  private key: KeyPair | null = null;
  private keyV2: XWingKeyPair | null = null;
  private arbiter: VerifiedArbiter | null = null;

  constructor(options: ClientOptions) {
    this.account = options.account;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.rpcUrl = options.rpcUrl ?? DEFAULT_RPC_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.publishedBuildsUrl = options.publishedBuildsUrl ?? PUBLISHED_BUILDS_URL;
    this.scanUrl = (options.scanUrl ?? DEFAULT_SCAN_URL).replace(/\/$/, "");
    this.partnerKey = options.partnerKey?.trim() || undefined;
    this.verifyQuote = options.verifyQuote ?? verifyQuoteWithIntel;
  }

  get address(): Address {
    return this.account.address;
  }

  // ---------------------------------------------------------------- session

  /** Sign-In with Ethereum. Throws EnclausError 403 with the reason when the wallet has no pilot access. */
  async signIn(): Promise<void> {
    const nonceResponse = await this.fetchImpl(`${this.baseUrl}/api/auth/nonce`, { cache: "no-store" });
    const nonceCookie = cookieFrom(nonceResponse, "enclaus_nonce");
    const { nonce } = (await nonceResponse.json()) as { nonce: string };
    const message = signInMessage({ address: this.address, domain: new URL(this.baseUrl).host, uri: `${this.baseUrl}/app`, nonce, issuedAt: new Date() });
    const signature = await this.account.signMessage({ message });
    const response = await this.fetchImpl(`${this.baseUrl}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(nonceCookie ? { cookie: nonceCookie } : {}) },
      body: JSON.stringify({ message, signature }),
    });
    if (!response.ok) throw new EnclausError(response.status, `sign-in failed: ${((await response.json().catch(() => ({}))) as { error?: string }).error ?? response.status}`);
    this.cookie = cookieFrom(response, "enclaus_session");
    if (!this.cookie) throw new EnclausError(500, "sign-in returned no session cookie");
  }

  private async api<T>(route: string, body?: unknown, retried = false): Promise<T> {
    if (!this.cookie) await this.signIn();
    const response = await this.fetchImpl(`${this.baseUrl}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie: this.cookie! },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401 && !retried) {
      this.cookie = null;
      return this.api(route, body, true);
    }
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new EnclausError(response.status, data.error ?? `HTTP ${response.status}`);
    return data;
  }

  /** The wallet's sealing key: the same derivation as the browser, so the owner can open the same boxes there. */
  async sealingKey(): Promise<KeyPair> {
    return (await this.sealingKeys()).v1;
  }

  /** Both sealing keys from the one signature: v1 (X25519) and v2 (X-Wing, hybrid post-quantum). */
  async sealingKeys(): Promise<{ v1: KeyPair; v2: XWingKeyPair }> {
    if (!this.key || !this.keyV2) {
      const signature = await this.account.signMessage({ message: sealingKeyMessage(this.address) });
      this.key = await sealingKeyFromSignature(signature);
      this.keyV2 = await sealingKeyV2FromSignature(signature);
    }
    return { v1: this.key, v2: this.keyV2 };
  }

  // ---------------------------------------------------------------- chain

  private chain() {
    return defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [this.rpcUrl] } } });
  }

  private publicClient() {
    return createPublicClient({ chain: this.chain(), transport: http(this.rpcUrl) });
  }

  /** ETH and USDG balances of this wallet (raw units: wei and 6-decimal USDG). */
  async balances(): Promise<{ ethWei: bigint; usdgUnits: bigint }> {
    const client = this.publicClient();
    const [ethWei, usdgUnits] = await Promise.all([
      client.getBalance({ address: this.address }),
      client.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [this.address] }),
    ]);
    return { ethWei, usdgUnits };
  }

  private async send(tx: { to: Address; data: Hex; value: bigint }): Promise<Hex> {
    const wallet = createWalletClient({ chain: this.chain(), transport: http(this.rpcUrl), account: this.account });
    const hash = await wallet.sendTransaction(tx);
    const receipt = await this.publicClient().waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new EnclausError(502, `transaction ${hash} reverted`);
    return hash;
  }

  // ---------------------------------------------------------------- arbiter

  /**
   * Fetches the arbiter's attestation and verifies it locally (never trusting enclaus.dev's own
   * check). Cached for this client. Throws when anything does not verify.
   */
  async verifyArbiter(): Promise<VerifiedArbiter> {
    if (this.arbiter) return this.arbiter;
    const response = await this.fetchImpl(`${this.baseUrl}/api/arbiter`, { cache: "no-store" });
    const doc = (await response.json()) as ArbiterAttestationDoc & { error?: string };
    if (!response.ok) throw new EnclausError(response.status, doc.error ?? "the arbiter's attestation is not available");
    const published = await this.publishedComposeHashes();
    const result = await verifyArbiterAttestation(doc, { verifyQuote: this.verifyQuote, publishedComposeHashes: published });
    this.arbiter = { sealingPublicKey: result.sealingPublicKey, sealingPublicKeyV2: result.sealingPublicKeyV2, signer: result.signer as Address, composeHash: result.composeHash, tcbStatus: result.tcbStatus };
    return this.arbiter;
  }

  /** Current (not retired) builds from the public repo's published list. */
  async publishedComposeHashes(): Promise<string[]> {
    const response = await this.fetchImpl(this.publishedBuildsUrl, { cache: "no-store" });
    if (!response.ok) throw new EnclausError(response.status, "could not read the published arbiter builds");
    return parsePublishedBuilds(await response.text());
  }

  // ---------------------------------------------------------------- tasks

  async openTasks(): Promise<PublicTask[]> {
    return (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=open")).tasks;
  }

  /** Tasks this wallet posted. */
  async myTasks(): Promise<PublicTask[]> {
    return (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=mine")).tasks;
  }

  /** Tasks this wallet asked for or works on. */
  async workTasks(): Promise<PublicTask[]> {
    return (await this.api<{ tasks: PublicTask[] }>("/api/tasks?view=work")).tasks;
  }

  async task(id: string): Promise<{ task: PublicTask; role: string; boxes: { terms?: AnySealedBox[] }; attempts: unknown[]; publicTerms?: TaskTerms | null }> {
    return this.api(`/api/tasks/${encodeURIComponent(id)}`);
  }

  // ---------------------------------------------------------------- steer Kestrel (token holders)

  /** This week's vote on the next bug class Kestrel learns: ballot, this wallet's vote, past results. */
  async steer(): Promise<SteerState> {
    return this.api<SteerState>("/api/steer");
  }

  /**
   * Votes (or changes this wallet's vote) for this week. `choice` is a ballot id from steer(). The wallet must
   * hold some of the token; its weight is its balance in the last block before the vote closes (Monday 00:00 UTC).
   */
  async steerVote(choice: string): Promise<SteerState> {
    return this.api<SteerState>("/api/steer", { choice });
  }

  // ---------------------------------------------------------------- worker

  /** Asks to work on a task. The requester sees this wallet and decides. */
  async requestTask(id: string): Promise<PublicTask> {
    const keys = await this.sealingKeys();
    return (await this.api<{ task: PublicTask }>(`/api/tasks/${encodeURIComponent(id)}/request`, { workerKey: keys.v1.publicKey, workerKeyV2: keys.v2.publicKey })).task;
  }

  /**
   * The task's terms (contract, condition, scenario). Open contests: the public terms, checked here
   * against the task's commitment. Otherwise opened with this wallet's key (requester or approved worker).
   */
  async openTerms(id: string): Promise<TaskTerms> {
    const detail = await this.task(id);
    if (detail.task.kind === "contest") {
      const terms = detail.publicTerms;
      if (!terms) throw new EnclausError(502, "the contest's public terms are missing");
      validateTerms(terms, id);
      if (!terms.contest || commitmentOfTerms(terms) !== detail.task.commitment) throw new EnclausError(502, "the contest's public terms do not match its commitment");
      return terms;
    }
    const keys = await this.sealingKeys();
    const box = detail.boxes.terms?.find((candidate) => candidate.to === keys.v2.keyId) ?? detail.boxes.terms?.find((candidate) => candidate.to === keys.v1.publicKey);
    if (!box) throw new EnclausError(403, "no terms are sealed to this wallet's key for that task (not approved yet, or another wallet)");
    return JSON.parse(await openAnyText(box, keys, `task-terms:${id}`)) as TaskTerms;
  }

  /**
   * Seals the exploit to the verified arbiter and submits it. If the arbiter's enclave was asleep,
   * waits while it starts (nothing is used meanwhile) and tries again, up to `waitSeconds`.
   * Open contests need no request first: any wallet may submit while the contest is open (5 a day
   * per wallet); if another wallet's exploit is being checked, this waits and seals again.
   */
  async submitExploit(id: string, exploitSource: string, waitSeconds = 240): Promise<{ task: PublicTask; verdict: { outcome: string }; signature: Hex; pending?: string }> {
    const arbiter = await this.verifyArbiter();
    const started = Date.now();
    for (;;) {
      const { task } = await this.task(id);
      const contest = task.kind === "contest";
      // A contest briefly shows "checking" while another wallet's exploit is judged: wait for it.
      const ready = contest ? task.state === "open" || task.state === "checking" : task.state === "working";
      if (!ready) throw new EnclausError(409, `the task is ${task.state}, not accepting a submission`);
      let retry = 15_000;
      if (task.state === "open" || task.state === "working") {
        const attempt = task.attemptsUsed + 1;
        const exploit = await sealTo(exploitSource, arbiter.sealingPublicKeyV2 ?? arbiter.sealingPublicKey, `exploit:${id}:${attempt}`);
        try {
          return await this.api(`/api/tasks/${encodeURIComponent(id)}/submit`, contest ? { exploit, attempt } : { exploit });
        } catch (error) {
          // 503: the enclave is starting. 409 in a contest: another wallet is being checked, or the
          // attempt number moved; re-read the task and seal again. Nothing was used either way.
          const retryable = error instanceof EnclausError && (error.status === 503 || (contest && error.status === 409 && /being checked|attempt number/.test(error.message)));
          if (!retryable || Date.now() - started > waitSeconds * 1000) throw error;
          if (contest && error.status === 409) retry = 5_000;
        }
      } else if (Date.now() - started > waitSeconds * 1000) {
        throw new EnclausError(409, "another submission is still being checked; try again shortly");
      }
      await sleep(retry);
    }
  }

  /** Asks again for a payout that did not go through yet. Safe to repeat. */
  async settle(id: string): Promise<{ task: PublicTask; pending?: string }> {
    return this.api(`/api/tasks/${encodeURIComponent(id)}/settle`, {});
  }

  // ---------------------------------------------------------------- requester

  /** Seals a new task (to the verified arbiter and to this wallet) and posts it. No money moves yet. */
  async postTask(input: NewTask): Promise<PublicTask> {
    amountUnits(input.bountyUsdg); // positive, <= 6 decimals, <= the pilot cap
    if (input.holderMinTokens !== undefined && !input.contest) throw new EnclausError(400, "holderMinTokens is only for contests");
    const arbiter = await this.verifyArbiter();
    const keys = await this.sealingKeys();
    // Format v2 (hybrid post-quantum) once the verified arbiter has an X-Wing key; an older one cannot open v2.
    const arbiterKey = arbiter.sealingPublicKeyV2 ?? arbiter.sealingPublicKey;
    const ownKey = arbiter.sealingPublicKeyV2 ? keys.v2.publicKey : keys.v1.publicKey;
    if (input.source !== undefined && input.deployedContract !== undefined) throw new EnclausError(400, "give source or deployedContract, not both");
    const target = await this.taskTarget(input);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    const terms: TaskTerms = {
      v: 1,
      taskId: id,
      target,
      condition: input.condition,
      bountyUsdg: input.bountyUsdg,
      maxAttempts: input.maxAttempts ?? 3,
      requesterKey: ownKey,
      salt: randomSalt(),
      ...(input.contest ? { contest: true as const } : {}),
    };
    validateTerms(terms, id);
    const text = JSON.stringify(terms);
    const sealed = { arbiter: await sealTo(text, arbiterKey, `task-terms:${id}`), requester: await sealTo(text, ownKey, `task-terms:${id}`) };
    const body = { id, commitment: commitmentOfTerms(terms), bountyUsdg: input.bountyUsdg, maxAttempts: terms.maxAttempts, deadlineHours: input.deadlineHours ?? 72, summary: input.summary, terms: sealed, requesterKey: ownKey, ...(input.contest ? { kind: "contest", publicTerms: terms, ...(input.holderMinTokens !== undefined ? { holderMin: input.holderMinTokens } : {}) } : {}) };
    return (await this.api<{ task: PublicTask }>("/api/tasks", body)).task;
  }

  /** The task's target from the input: source as given, or a deployed contract pinned to a block. */
  private async taskTarget(input: NewTask): Promise<TaskTerms["target"]> {
    if (input.deployedContract) {
      const { address, blockNumber } = input.deployedContract;
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new EnclausError(400, "deployedContract.address is not an address");
      const client = this.publicClient();
      const code = await client.getCode({ address });
      if (!code || code === "0x") throw new EnclausError(400, `there is no contract at ${address} on Robinhood Chain`);
      // Pin a few blocks behind head so a block that could still be replaced is not used.
      const block = blockNumber ?? ((await client.getBlockNumber()) - 5n).toString();
      if (!/^\d+$/.test(block)) throw new EnclausError(400, "deployedContract.blockNumber must be a block number");
      return { kind: "fork", address, blockNumber: block };
    }
    if (input.source === undefined) throw new EnclausError(400, "give source or deployedContract");
    return { kind: "source", source: input.source, scenarioEth: input.scenarioEth ?? "0" };
  }

  /** Approving a worker: asks for the two escrow transactions and checks every field. Sends nothing. */
  async prepareLock(id: string): Promise<LockPlan> {
    const arbiter = await this.verifyArbiter();
    const { task } = await this.task(id);
    if (task.state !== "requested" || !task.worker) throw new EnclausError(409, `the task is ${task.state}; a worker must ask first`);
    const commitment = await this.commitmentOf(id);
    const prepared = await this.api<{ steps: { to: Address; data: Hex; value: string }[]; workerKey: string; workerKeyV2?: string | null; expiresAt: string }>(`/api/tasks/${encodeURIComponent(id)}/lock/prepare`, {});
    // Re-check Bull's transactions here, as if they came straight from Bull: nothing from the app is trusted blindly.
    const checked = verifyBullAgreement(
      { chainId: 4663, agreement: BULL.agreement, steps: prepared.steps.map((step) => ({ transaction: step })) },
      { payer: this.address, payee: task.worker as Address, arbiter: arbiter.signer, amountUsdg: task.bountyUsdg, commitment, expiryHours: task.deadlineHours },
      { maxFeeWei: MAX_FEE_WEI, now: BigInt(Math.floor(Date.now() / 1000)) },
    );
    return { taskId: id, worker: task.worker as Address, bountyUsdg: task.bountyUsdg, feeWei: checked.feeWei, deadlineHours: task.deadlineHours, contract: BULL.agreement, steps: checked.steps, workerKey: prepared.workerKey, workerKeyV2: prepared.workerKeyV2 ?? null };
  }

  /** Sends a checked lock plan (approve + create agreement), seals the terms to the worker and records the lock. */
  async lock(plan: LockPlan): Promise<PublicTask> {
    const keys = await this.sealingKeys();
    const detail = await this.task(plan.taskId);
    const own = detail.boxes.terms?.find((box) => box.to === keys.v2.keyId) ?? detail.boxes.terms?.find((box) => box.to === keys.v1.publicKey);
    if (!own) throw new EnclausError(403, "your own sealed copy of the terms was not found");
    const text = await openAnyText(own, keys, `task-terms:${plan.taskId}`);
    let lockTx: Hex | undefined;
    for (const step of plan.steps) lockTx = await this.send(step);
    const workerTerms = await sealTo(text, plan.workerKeyV2 ?? plan.workerKey, `task-terms:${plan.taskId}`);
    for (let i = 0; i < 30; i++) {
      try {
        return (await this.api<{ task: PublicTask }>(`/api/tasks/${encodeURIComponent(plan.taskId)}/lock/confirm`, { txHash: lockTx, workerTerms })).task;
      } catch (error) {
        if (!(error instanceof EnclausError && error.status === 404)) throw error;
        await sleep(2000);
      }
    }
    throw new EnclausError(504, `lock transaction ${lockTx} was sent but the app could not confirm it yet; call lock confirm again later`);
  }

  /** After the deadline: sends Bull's refund to the contract the agreement lives on, then records it. */
  async refund(id: string): Promise<PublicTask> {
    const { task } = await this.task(id);
    if (!task.agreementId || !task.agreementExpiresAt) throw new EnclausError(409, "this task has no locked escrow");
    if (Date.now() / 1000 < task.agreementExpiresAt) throw new EnclausError(409, `the escrow can be refunded after ${new Date(task.agreementExpiresAt * 1000).toISOString()}`);
    const contract = (task.agreementContract ?? BULL_AGREEMENTS[BULL_AGREEMENTS.length - 1]) as Address;
    const txHash = await this.send(refundTx(BigInt(task.agreementId), contract));
    return (await this.api<{ task: PublicTask }>(`/api/tasks/${encodeURIComponent(id)}/refund`, { txHash })).task;
  }

  // ---------------------------------------------------------------- free Kestrel scans

  /** A holder pass for free Kestrel scans: one signature, valid until the end of the UTC day, no transaction. */
  async holderPass(nowSeconds = BigInt(Math.floor(Date.now() / 1000))): Promise<string> {
    const validUntil = endOfUtcDay(nowSeconds);
    const signature = await this.account.signMessage({ message: holderPassMessage(this.address, validUntil) });
    return encodeHolderPass(this.address, validUntil, signature);
  }

  /**
   * One free Kestrel scan with this wallet's holder pass. Never pays: when the wallet is not a holder or
   * has no free scans left today, it returns { free: false, reason, offer } (the scan API's payment offer)
   * instead of a result. Docs: https://enclaus.dev/docs/scan-api
   */
  async freeScan(input: { source: string; scenarioEth?: string; condition?: unknown }): Promise<
    | { free: true; result: Record<string, unknown>; leftToday: number; perDay: number }
    | { free: false; reason: string; offer: unknown }
  > {
    const response = await this.fetchImpl(`${this.scanUrl}/v1/scan`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-holder-pass": await this.holderPass() },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 200) {
      const free = body.free as { leftToday: number; perDay: number };
      return { free: true, result: body, leftToday: free.leftToday, perDay: free.perDay };
    }
    if (response.status === 402) return { free: false, reason: String(body.freeScan ?? "free scans are not available for this wallet"), offer: body };
    throw new EnclausError(response.status, String(body.error ?? `scan API answered ${response.status}`));
  }

  /**
   * Checks a contract already live on Robinhood Chain by address, free (no wallet, no payment), the way an
   * agent would before it swaps, approves or deposits. Kestrel fetches the verified source and tries exploits.
   * A contract verified across several files is flattened and scanned too (its own import remappings applied);
   * one that cannot be flattened or compiled comes back as could-not-check, never throws. Limits: the contract
   * must be verified (Sourcify or Blockscout); it is not an audit and a clean result is not proof the contract
   * is safe; the scan runs on Enclaus's server, not in an enclave. The service does not return exploit code for a
   * scan by address, so exploitSource is null (kept for older servers); functionsUsed says what the exploit calls.
   * Nothing scanned (kind setup-reverted, no-callable-functions, nothing-scanned) and a run past the service's
   * deadline (kind timeout) come back as could-not-check.
   */
  async scanAddress(address: Address): Promise<
    | { checked: true; found: boolean; summary: string; exploitSource: string | null; functionsUsed: string[]; tried: number; contractName: string; compiler: string; reason: string | null }
    | { checked: false; reason: string; kind: "not-verified" | "multi-file" | "flatten-failed" | "fetch-failed" | "setup-reverted" | "no-callable-functions" | "nothing-scanned" | "timeout" | "busy" | "quota" | "unscannable" }
  > {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new EnclausError(400, "address must be 0x and 40 hex characters");
    const response = await this.fetchImpl(`${this.scanUrl}/v1/scan-address/${address}`, { headers: { accept: "application/json", ...(this.partnerKey ? { "x-partner-key": this.partnerKey } : {}) } });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 200) {
      return {
        checked: true,
        found: Boolean(body.found),
        summary: String(body.summary ?? ""),
        exploitSource: (body.exploitSource as string | null) ?? null,
        functionsUsed: Array.isArray(body.functionsUsed) ? body.functionsUsed.map(String) : [],
        tried: Number(body.tried ?? 0),
        contractName: String(body.contractName ?? "Contract"),
        compiler: String(body.compiler ?? ""),
        reason: (body.reason as string | null) ?? null,
      };
    }
    const reason = String(body.error ?? `the scan API answered ${response.status}`);
    if (response.status === 422) return { checked: false, reason, kind: (body.kind as "not-verified" | "multi-file" | "flatten-failed" | "fetch-failed" | "setup-reverted" | "no-callable-functions" | "nothing-scanned") ?? "not-verified" };
    if (response.status === 504) return { checked: false, reason, kind: "timeout" };
    if (response.status === 429) return { checked: false, reason, kind: "quota" };
    if (response.status === 503) return { checked: false, reason, kind: "busy" };
    if (response.status === 400) return { checked: false, reason, kind: "unscannable" };
    throw new EnclausError(response.status, reason);
  }

  /**
   * What an agent should know before it approves a token to a spender contract, free and read-only (never
   * sends a transaction): the exploit scan of the spender (same as scanAddress), plus the allowance this wallet
   * (or `owner`) has ALREADY granted that spender, with an unlimited allowance flagged. An unlimited approval to
   * the wrong spender is a common way agent wallets get drained, so this is the check to run first. The same
   * limits as scanAddress apply to
   * the spender verdict: not an audit, a clean result is not proof the spender is safe, scans are not in an enclave.
   */
  async checkApproval(
    token: Address,
    spender: Address,
    owner?: Address,
  ): Promise<{
    token: Address;
    spender: Address;
    owner: Address;
    allowance: { raw: string; isUnlimited: boolean; decimals: number | null; display: string | null };
    spenderScan: Awaited<ReturnType<EnclausClient["scanAddress"]>>;
  }> {
    for (const [label, value] of [["token", token], ["spender", spender], ["owner", owner]] as const) {
      if (value !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new EnclausError(400, `${label} must be 0x and 40 hex characters`);
    }
    const who = (owner ?? this.address) as Address;
    const client = this.publicClient();
    const raw = (await client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [who, spender] })) as bigint;
    let decimals: number | null = null;
    try {
      decimals = Number(await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }));
    } catch {
      decimals = null;
    }
    // type(uint256).max and the common "max >> 1" both land above 2^255; no real balance reaches it.
    const isUnlimited = raw >= 2n ** 255n;
    const display = decimals !== null && !isUnlimited ? formatUnits(raw, decimals) : null;
    const spenderScan = await this.scanAddress(spender);
    return { token, spender, owner: who, allowance: { raw: raw.toString(), isUnlimited, decimals, display }, spenderScan };
  }

  /**
   * What an agent should check before it keeps trusting a contract that sits behind an upgradeable proxy:
   * reads the proxy's EIP-1967 implementation slot (and the admin and beacon slots) on Robinhood Chain and
   * scans the CURRENT implementation's code the way scanAddress does. Pass the implementation the agent last
   * saw as `knownImplementation` and `changed` tells you whether the proxy has been upgraded since. Read-only:
   * never sends a transaction. A proxy can be pointed at new code from under an allowance or a deposit, so
   * re-checking (and re-scanning) the implementation after an upgrade is the point of this call. If the
   * address is not a recognised EIP-1967 proxy, `isProxy` is false and there is nothing to scan. The same
   * limits as scanAddress apply to the implementation verdict: not an audit, a clean result is not proof it is
   * safe, scans are not in an enclave.
   */
  async checkUpgrade(
    proxy: Address,
    knownImplementation?: Address,
  ): Promise<{
    proxy: Address;
    isProxy: boolean;
    implementation: Address | null;
    admin: Address | null;
    beacon: Address | null;
    changed: boolean | null;
    implementationScan: Awaited<ReturnType<EnclausClient["scanAddress"]>> | null;
  }> {
    for (const [label, value] of [["proxy", proxy], ["knownImplementation", knownImplementation]] as const) {
      if (value !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new EnclausError(400, `${label} must be 0x and 40 hex characters`);
    }
    const client = this.publicClient();
    const readAddressSlot = async (slot: Hex): Promise<Address | null> => {
      const word = await client.getStorageAt({ address: proxy, slot });
      if (!word || word.length < 66) return null;
      const low = `0x${word.slice(26)}`;
      if (/^0x0{40}$/.test(low)) return null;
      return getAddress(low);
    };
    const admin = await readAddressSlot(EIP1967_ADMIN_SLOT);
    const beacon = await readAddressSlot(EIP1967_BEACON_SLOT);
    let implementation = await readAddressSlot(EIP1967_IMPLEMENTATION_SLOT);
    // A beacon proxy keeps no implementation slot of its own; the beacon contract answers implementation().
    if (!implementation && beacon) {
      try {
        implementation = getAddress(
          (await client.readContract({
            address: beacon,
            abi: [{ type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }],
            functionName: "implementation",
          })) as Address,
        );
      } catch {
        implementation = null;
      }
    }
    const isProxy = implementation !== null;
    const changed = knownImplementation ? implementation?.toLowerCase() !== knownImplementation.toLowerCase() : null;
    const implementationScan = implementation ? await this.scanAddress(implementation) : null;
    return { proxy, isProxy, implementation, admin, beacon, changed, implementationScan };
  }

  // ---------------------------------------------------------------- public record ("check before you hire")

  /**
   * One worker wallet's public record on Enclaus: how many sealed tasks it has attempted, how many
   * exploits it has proven, what it has been paid (with each release transaction), and when it was
   * first and last active. Public and read-only (no sign-in). Counts and outcomes only — sealed task
   * content is never part of it. An unknown wallet comes back with zeroes, not an error. Use it to
   * check a worker before you hire or trust it.
   */
  async workerRecord(address: Address): Promise<WorkerRecord> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new EnclausError(400, "address must be 0x and 40 hex characters");
    const response = await this.fetchImpl(`${this.baseUrl}/api/workers/${address}`, { headers: { accept: "application/json" }, cache: "no-store" });
    const body = (await response.json().catch(() => ({}))) as WorkerRecord & { error?: string };
    if (!response.ok) throw new EnclausError(response.status, body.error ?? `HTTP ${response.status}`);
    return body;
  }

  /** The public worker board: every wallet that has attempted a task or been paid, with its counts. */
  async workerBoard(): Promise<WorkerBoardRow[]> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/workers`, { headers: { accept: "application/json" }, cache: "no-store" });
    const body = (await response.json().catch(() => ({}))) as { workers?: WorkerBoardRow[]; error?: string };
    if (!response.ok) throw new EnclausError(response.status, body.error ?? `HTTP ${response.status}`);
    return body.workers ?? [];
  }

  private async commitmentOf(id: string): Promise<Hex> {
    const terms = await this.openTerms(id);
    return commitmentOfTerms(terms);
  }
}

export const PILOT_MAX_BOUNTY_USDG = MAX_BOUNTY_USDG;

/** Compose hashes from PUBLISHED.md table rows, skipping rows marked retired. */
export function parsePublishedBuilds(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith("|") && !/retired/i.test(line))
    .map((line) => line.match(/`([0-9a-f]{64})`/)?.[1])
    .filter((hash): hash is string => Boolean(hash));
}

function cookieFrom(response: Response, name: string): string | null {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(new RegExp(`${name}=[^;]+`));
  return match ? match[0] : null;
}

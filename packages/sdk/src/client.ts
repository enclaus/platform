// EnclausClient: everything an agent or script needs to work on Enclaus, or to post a sealed task,
// without re-implementing the sealing, the wallet sign-in or the escrow checks.
//
// Trust rules (the same as the web app's, applied on the caller's side):
//   - Nothing is sealed to the arbiter until its enclave attestation verifies HERE: Intel's DCAP
//     signature on the TDX quote, both keys bound in the report data, the event log replayed to
//     RTMR3, and a compose hash listed in the public repo's arbiter/enclave/PUBLISHED.md.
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
import { type PaidScanDeps, type PaidScanOutcome, type PayWith, type ScanInput, type ScanQuote, payScan, quoteScan, resumePaidScan } from "./paid-scan.ts";
import {
  type ArbiterAttestationDoc,
  type Condition,
  type KeyPair,
  type AnySealedBox,
  type FixSubmission,
  type RetestJson,
  type RetestOutcome,
  type TaskTerms,
  FINAL_STATES,
  boxHashAny,
  commitmentOfTerms,
  findOwnBox,
  fixCommitment,
  openAnyText,
  parseSealingSecret,
  randomSalt,
  retestFromJson,
  sealTo,
  sealingKeyFromSignature,
  sealingKeyMessage,
  sealingKeyV2FromSignature,
  sealingKeyV3FromSignature,
  type XWingKeyPair,
  signInMessage,
  validateFix,
  validateTerms,
  verifyArbiterAttestation,
  verifyRetest,
  verifyRetestPq,
  verifyVerdict as verifyVerdictClassical,
  verifyVerdictPq,
  verdictFromJson,
} from "@enclaus/core";
import { BULL, BULL_AGREEMENTS, MAX_BOUNTY_USDG, USDG, amountUnits, refundTx, verifyBullAgreement } from "@enclaus/escrow";
import { encodeHolderPass, endOfUtcDay, holderPassMessage } from "./holder-pass.ts";
import { verifyQuoteWithIntel } from "./quote.ts";

export const DEFAULT_BASE_URL = "https://enclaus.dev";
export const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const DEFAULT_SCAN_URL = "https://kestrel.enclaus.dev";
export const PUBLISHED_BUILDS_URL = "https://raw.githubusercontent.com/enclaus/platform/main/arbiter/enclave/PUBLISHED.md";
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
  /** True when the requester gets the winning exploit once the worker is paid. Workers: read this before you ask. */
  deliverExploit?: boolean;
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
  /** ML-DSA-65 verdict key (arbiter 0.6.0+), bound in the quote; null for an older arbiter. */
  verdictPublicKeyPq: string | null;
  composeHash: string;
  tcbStatus: string;
  /** True from arbiter 0.7.0 on: it can hand a paid exploit to the requester and retest fixes. */
  deliversExploits: boolean;
}

/** One retest of fixed code with the exploit that was paid for, checked and opened on this machine. */
export interface RetestReport {
  number: number;
  /**
   * "stopped": the exploit works on the original and not on the fix. "still-works": it works on both.
   * "not-comparable": it did not work, but the code changed in a way that could explain that, so it does
   * not show the bug is gone. "not-tested": no answer (for example the fix does not compile); not counted.
   */
  result: RetestOutcome;
  issuedAt: number;
  /** The arbiter's signatures, checked here. Do not rely on `result` when `checked.ok` is false. */
  checked: { classical: boolean; postQuantum: boolean | null; ok: boolean };
  /** Why, what changed, and the salt that proves which code was tested. Null once deleted (after 30 days). */
  details: { message: string; changes: string[]; fixSalt: Hex } | null;
}

/** A retest as the app returns it. */
interface SignedRetest {
  retest: RetestJson;
  signature: Hex;
  pqSignature?: string | null;
  details: AnySealedBox | null;
}

/** A signed verdict as the app returns it (GET /api/tasks/:id attempts, or a submit answer). */
export interface SignedVerdict {
  verdict: Parameters<typeof verdictFromJson>[0];
  signature: Hex;
  /** ML-DSA-65 signature, hex; present from arbiter 0.6.0 on. */
  pqSignature?: string | null;
}

/**
 * When arbiter 0.6.0 (the first with an ML-DSA verdict key) was live: 2026-12-26 08:30 UTC, in the
 * verdict's issuedAt seconds. A verdict issued before it never had a PQ signature.
 */
export const PQ_VERDICTS_SINCE = 1_798_273_800n;

/**
 * Both checks against the locally verified arbiter. `postQuantum` is null when no PQ signature can exist:
 * the arbiter has no ML-DSA key, or the verdict was issued before PQ_VERDICTS_SINCE and carries none.
 * Otherwise a missing or wrong PQ signature is false. issuedAt is covered by the classical signature, so a
 * newer verdict cannot be passed off as an old one to hide a stripped PQ signature.
 */
export interface VerdictCheck {
  classical: boolean;
  postQuantum: boolean | null;
  /** Both that apply are true. */
  ok: boolean;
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
  /** RPCs for paying a scan from Base or Arbitrum (default: publicnode). */
  originRpcUrls?: Partial<Record<"base" | "arbitrum", string>>;
  /**
   * The local secret mixed into this wallet's v3 sealing key (32 bytes, or 64 hex characters, or the
   * browser's backup file text). With it, what is sealed to you cannot be rebuilt from the wallet key
   * alone, e.g. by a future quantum computer. Give this or `sealingSecretFile`.
   * Without either, the client still opens older boxes but refuses to post or request a task.
   */
  sealingSecret?: Uint8Array | string;
  /**
   * A file holding that secret (hex, or the browser's enclaus-sealing-<address>.json backup). Created
   * with a new random secret (mode 600) the first time if it does not exist. Node only.
   */
  sealingSecretFile?: string;
  /** Where to say that a new sealing secret file was created (default: console.warn, i.e. stderr). */
  onNotice?: (message: string) => void;
  /** Test seams. */
  sendTransfer?: PaidScanDeps["sendTransfer"];
  fetchImpl?: typeof fetch;
  verifyQuote?: typeof verifyQuoteWithIntel;
}

/** Thrown (status 412) when the client would seal to its own key but has no v3 sealing secret. */
export const SEALING_SECRET_MISSING =
  "no sealing secret: set sealingSecret or sealingSecretFile (MCP: ENCLAUS_SEALING_SECRET_FILE). Without it this wallet's key comes from its signature alone, which a future quantum computer could rebuild, so nothing new is sealed to it";

export class EnclausError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Task states after which nothing changes. */
const FINISHED: ReadonlySet<string> = FINAL_STATES;

/** Handing over exploits came with arbiter 0.7.0. The version is a hint from the app; it decides nothing about trust. */
function deliversExploits(version: string | undefined): boolean {
  const [major, minor] = (version ?? "").split(".").map(Number);
  return major > 0 || (major === 0 && minor >= 7);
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
  private readonly paidScanDeps: PaidScanDeps;
  private readonly verifyQuote: typeof verifyQuoteWithIntel;
  private cookie: string | null = null;
  private key: KeyPair | null = null;
  private keyV2: XWingKeyPair | null = null;
  private keyV3: XWingKeyPair | null = null;
  private readonly sealingSecretOption: Uint8Array | string | undefined;
  private readonly sealingSecretFile: string | undefined;
  private readonly onNotice: (message: string) => void;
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
    this.paidScanDeps = { account: this.account, fetchImpl: (...args) => this.fetchImpl(...args), scanUrl: this.scanUrl, originRpcUrls: options.originRpcUrls, sendTransfer: options.sendTransfer };
    if (options.sealingSecret !== undefined && options.sealingSecretFile !== undefined) throw new EnclausError(400, "give sealingSecret or sealingSecretFile, not both");
    this.sealingSecretOption = options.sealingSecret;
    this.sealingSecretFile = options.sealingSecretFile?.trim() || undefined;
    this.onNotice = options.onNotice ?? ((message) => console.warn(message));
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

  /**
   * The wallet's sealing keys from its one signature: v1 (X25519) and v2 (X-Wing) from the signature
   * alone, kept to open older boxes, and v3 (X-Wing, signature + local secret), the only key new data is
   * sealed to. v3 is null when no sealing secret is configured.
   */
  async sealingKeys(): Promise<{ v1: KeyPair; v2: XWingKeyPair; v3: XWingKeyPair | null }> {
    if (!this.key || !this.keyV2) {
      const secret = await this.loadSealingSecret();
      const signature = await this.account.signMessage({ message: sealingKeyMessage(this.address) });
      this.key = await sealingKeyFromSignature(signature);
      this.keyV2 = await sealingKeyV2FromSignature(signature);
      this.keyV3 = secret ? await sealingKeyV3FromSignature(signature, secret) : null;
    }
    return { v1: this.key, v2: this.keyV2, v3: this.keyV3 };
  }

  /** The key to seal to ourselves (and to give requesters): v3 only, never a silent downgrade to v2. */
  private async ownSealingKey(): Promise<XWingKeyPair> {
    const { v3 } = await this.sealingKeys();
    if (!v3) throw new EnclausError(412, SEALING_SECRET_MISSING);
    return v3;
  }

  private async loadSealingSecret(): Promise<Uint8Array | null> {
    if (this.sealingSecretOption !== undefined) {
      const option = this.sealingSecretOption;
      return typeof option === "string" ? parseSealingSecret(option, this.address) : parseSealingSecret(Array.from(option, (b) => b.toString(16).padStart(2, "0")).join(""));
    }
    if (!this.sealingSecretFile) return null;
    // Loaded lazily so the SDK still imports where node:fs does not exist.
    const { loadSealingSecretFile, sealingSecretCreatedNotice } = await import("@enclaus/core/secret-file");
    const loaded = await loadSealingSecretFile(this.sealingSecretFile, { create: true, address: this.address });
    if (loaded.created) this.onNotice(sealingSecretCreatedNotice(this.sealingSecretFile));
    return loaded.secret;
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
    const doc = (await response.json()) as ArbiterAttestationDoc & { version?: string; error?: string };
    if (!response.ok) throw new EnclausError(response.status, doc.error ?? "the arbiter's attestation is not available");
    const published = await this.publishedComposeHashes();
    const result = await verifyArbiterAttestation(doc, { verifyQuote: this.verifyQuote, publishedComposeHashes: published });
    this.arbiter = { sealingPublicKey: result.sealingPublicKey, sealingPublicKeyV2: result.sealingPublicKeyV2, signer: result.signer as Address, verdictPublicKeyPq: result.verdictPublicKeyPq, composeHash: result.composeHash, tcbStatus: result.tcbStatus, deliversExploits: deliversExploits(doc.version) };
    return this.arbiter;
  }

  /**
   * Checks a verdict's signatures on this machine: EIP-712 by the arbiter's signer, and ML-DSA-65 by
   * its post-quantum key when the verified arbiter has one. Never trusts enclaus.dev's own check.
   * Note the arbiter's keys belong to the enclave app; a verdict from a retired build still verifies.
   */
  async verifyVerdict(signed: SignedVerdict): Promise<VerdictCheck> {
    const arbiter = await this.verifyArbiter();
    const verdict = verdictFromJson(signed.verdict);
    const classical = await verifyVerdictClassical(verdict, signed.signature, arbiter.signer).catch(() => false);
    const hasPq = typeof signed.pqSignature === "string" && signed.pqSignature.length > 0;
    const postQuantum = !arbiter.verdictPublicKeyPq || (!hasPq && verdict.issuedAt < PQ_VERDICTS_SINCE)
      ? null
      : hasPq && verifyVerdictPq(verdict, signed.pqSignature as string, arbiter.verdictPublicKeyPq);
    return { classical, postQuantum, ok: classical && postQuantum !== false };
  }

  /** Checks one recorded attempt of a task (its signed verdict) on this machine. */
  async verifyAttempt(id: string, attempt: number): Promise<VerdictCheck & { outcome: string | null }> {
    const { attempts } = await this.task(id);
    const row = (attempts as { attempt: number; outcome: string | null; verdict_json: string | null; signature: string | null; pq_signature?: string | null }[]).find((entry) => entry.attempt === attempt);
    if (!row?.verdict_json || !row.signature) throw new EnclausError(404, `task ${id} has no signed verdict for attempt ${attempt}`);
    const check = await this.verifyVerdict({ verdict: JSON.parse(row.verdict_json), signature: row.signature as Hex, pqSignature: row.pq_signature ?? null });
    return { ...check, outcome: row.outcome };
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

  async task(id: string): Promise<{ task: PublicTask; role: string; boxes: { terms?: AnySealedBox[]; retests?: (SignedRetest & { number: number })[] }; attempts: unknown[]; publicTerms?: TaskTerms | null }> {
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
    const own = await this.ownSealingKey();
    const keys = await this.sealingKeys();
    // workerKeyV2 carries the v3 key (the server cannot tell them apart; both are X-Wing). The v1 key is
    // still required by the API shape, but the app refuses v1 terms since 2026-12-15.
    return (await this.api<{ task: PublicTask }>(`/api/tasks/${encodeURIComponent(id)}/request`, { workerKey: keys.v1.publicKey, workerKeyV2: own.publicKey })).task;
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
    const box = findOwnBox(detail.boxes.terms, keys);
    if (!box) {
      if (FINISHED.has(detail.task.state)) throw new EnclausError(404, "no copy of the terms is sealed to this wallet's key: copies sealed to people are deleted 30 days after a task is paid or refunded (https://enclaus.dev/docs/privacy)");
      throw new EnclausError(403, "no terms are sealed to this wallet's key for that task (not approved yet, or another wallet)");
    }
    const text = await openAnyText(box, keys, `task-terms:${id}`);
    await this.resealOwnTerms(id, detail, box, text);
    return JSON.parse(text) as TaskTerms;
  }

  /**
   * A requester's own copy of a live task's terms that was sealed to an older key (v1, or v2 from the
   * signature alone) is replaced by one sealed to the v3 key (docs/plan-pq-v3.md, 1c). Best effort:
   * a failure leaves the old copy, which still opens. Already-copied ciphertext stays as strong as before.
   */
  private async resealOwnTerms(id: string, detail: { task: PublicTask; role: string }, box: AnySealedBox, text: string): Promise<void> {
    const { v3 } = await this.sealingKeys();
    if (!v3 || box.to === v3.keyId || detail.role !== "requester" || detail.task.kind === "contest" || FINISHED.has(detail.task.state)) return;
    try {
      const fresh = await sealTo(text, v3.publicKey, `task-terms:${id}`);
      if ((await openAnyText(fresh, { v3 }, `task-terms:${id}`)) !== text) return;
      await this.api(`/api/tasks/${encodeURIComponent(id)}/reseal`, { terms: fresh, replaces: await boxHashAny(box) });
    } catch (error) {
      this.onNotice(`Could not re-seal your copy of task ${id} to your v3 key (the old copy still opens): ${(error as Error).message}`);
    }
  }

  /**
   * Seals the exploit to the verified arbiter and submits it. If the arbiter's enclave was asleep,
   * waits while it starts (nothing is used meanwhile) and tries again, up to `waitSeconds`.
   * Open contests need no request first: any wallet may submit while the contest is open (5 a day
   * per wallet); if another wallet's exploit is being checked, this waits and seals again.
   */
  async submitExploit(id: string, exploitSource: string, waitSeconds = 240): Promise<{ task: PublicTask; verdict: { outcome: string }; signature: Hex; pqSignature?: string | null; pending?: string; checked: VerdictCheck }> {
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
          const answer = await this.api<{ task: PublicTask; verdict: SignedVerdict["verdict"]; signature: Hex; pqSignature?: string | null; pending?: string }>(`/api/tasks/${encodeURIComponent(id)}/submit`, contest ? { exploit, attempt } : { exploit });
          // The app checked both signatures before recording; check again here, without trusting it.
          return { ...answer, checked: await this.verifyVerdict(answer) };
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

  /**
   * Seals a new task (to the verified arbiter and to this wallet) and posts it. No money moves yet.
   * Exclusive tasks carry the hand-over rule, as in the app: once the worker is paid, this wallet can open
   * the exploit (openExploit) and test fixes with it (retest). Workers see the rule before they ask.
   */
  async postTask(input: NewTask): Promise<PublicTask> {
    amountUnits(input.bountyUsdg); // positive, <= 6 decimals, <= the pilot cap
    if (input.holderMinTokens !== undefined && !input.contest) throw new EnclausError(400, "holderMinTokens is only for contests");
    const arbiter = await this.verifyArbiter();
    // Our own copy (and every verdict's details) is sealed to the v3 key only: refuse rather than downgrade.
    const own = await this.ownSealingKey();
    if (!arbiter.sealingPublicKeyV2) throw new EnclausError(503, "the verified arbiter has no X-Wing (format v2) key; the app accepts only format v2 since 2026-12-15");
    const arbiterKey = arbiter.sealingPublicKeyV2;
    const ownKey = own.publicKey;
    if (input.source !== undefined && input.deployedContract !== undefined) throw new EnclausError(400, "give source or deployedContract, not both");
    const target = await this.taskTarget(input);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    const deliverExploit = !input.contest && arbiter.deliversExploits;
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
      ...(deliverExploit ? { deliverExploit: true as const } : {}),
    };
    validateTerms(terms, id);
    const text = JSON.stringify(terms);
    const sealed = { arbiter: await sealTo(text, arbiterKey, `task-terms:${id}`), requester: await sealTo(text, ownKey, `task-terms:${id}`) };
    const body = { id, commitment: commitmentOfTerms(terms), bountyUsdg: input.bountyUsdg, maxAttempts: terms.maxAttempts, deadlineHours: input.deadlineHours ?? 72, summary: input.summary, terms: sealed, requesterKey: ownKey, ...(input.contest ? { kind: "contest", publicTerms: terms, ...(input.holderMinTokens !== undefined ? { holderMin: input.holderMinTokens } : {}) } : { deliverExploit }) };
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
    const own = findOwnBox(detail.boxes.terms, keys);
    if (!own) throw new EnclausError(403, "your own sealed copy of the terms was not found");
    const text = await openAnyText(own, keys, `task-terms:${plan.taskId}`);
    await this.resealOwnTerms(plan.taskId, detail, own, text);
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

  // ---------------------------------------------------------------- after payment: exploit and retests

  /**
   * The exploit you paid for, opened with this wallet's key. Requester only, for tasks with `deliverExploit`,
   * once the worker is paid and for 30 days after. Waits if the arbiter's enclave is starting.
   */
  async openExploit(id: string, waitSeconds = 240): Promise<string> {
    const detail = await this.task(id);
    if (!detail.task.deliverExploit) throw new EnclausError(409, "this task does not hand over its exploit: only tasks posted with that rule do");
    const attempt = (detail.attempts as { attempt: number; outcome: string | null }[]).find((entry) => entry.outcome === "condition-true")?.attempt;
    if (attempt === undefined) throw new EnclausError(409, "no exploit has been confirmed for this task");
    const { exploit } = await this.whileArbiterStarts(waitSeconds, () => this.api<{ exploit: AnySealedBox }>(`/api/tasks/${encodeURIComponent(id)}/deliver`, {}));
    return openAnyText(exploit, await this.sealingKeys(), `delivered-exploit:${id}:${attempt}`);
  }

  /**
   * Runs the paid exploit against your fixed code: the whole file, with the same Scenario as the original.
   * 3 per task within 30 days of payment, at no extra cost; "not-tested" is not counted. Tasks posted with
   * source only. The fix is sealed to the verified arbiter and not stored. It covers this one exploit: it
   * does not look for other bugs or check that the contract still works. Can take a few minutes; if the
   * connection drops, look at retests() before sending it again.
   */
  async retest(id: string, fixedSource: string, waitSeconds = 240): Promise<RetestReport & { left: number }> {
    const fix: FixSubmission = { v: 1, source: fixedSource, salt: randomSalt() };
    validateFix(fix);
    const arbiter = await this.verifyArbiter();
    if (!arbiter.sealingPublicKeyV2) throw new EnclausError(503, "the verified arbiter has no X-Wing (format v2) key, so nothing is sealed to it");
    const { task, boxes } = await this.task(id);
    if (!task.deliverExploit) throw new EnclausError(409, "this task has no retests: only tasks posted with the hand-over rule do");
    if ((await this.openTerms(id)).target.kind !== "source") throw new EnclausError(400, "retests are for tasks posted with source, not for a deployed contract");
    const number = Math.max(0, ...(boxes.retests ?? []).map((entry) => entry.number)) + 1;
    const box = await sealTo(JSON.stringify(fix), arbiter.sealingPublicKeyV2, `fix:${id}:${number}`);
    const answer = await this.whileArbiterStarts(waitSeconds, () => this.api<SignedRetest & { left: number }>(`/api/tasks/${encodeURIComponent(id)}/retest`, { fix: box, number }));
    const sent = { fixHash: `0x${await boxHashAny(box)}`, fixCommitment: fixCommitment(fix.source, fix.salt) };
    // The arbiter signed what it opened: it must be the very box and code sent here.
    if (answer.retest.number !== number || answer.retest.fixHash.toLowerCase() !== sent.fixHash.toLowerCase() || answer.retest.fixCommitment.toLowerCase() !== sent.fixCommitment.toLowerCase()) {
      throw new EnclausError(502, "the signed retest is not about the code that was sent");
    }
    return { ...(await this.retestReport(id, answer)), left: answer.left };
  }

  /** This task's finished retests, each checked and opened here. Requester only; empty for anyone else. */
  async retests(id: string): Promise<RetestReport[]> {
    const { boxes } = await this.task(id);
    return Promise.all((boxes.retests ?? []).map((entry) => this.retestReport(id, entry)));
  }

  private async retestReport(id: string, signed: SignedRetest): Promise<RetestReport> {
    const arbiter = await this.verifyArbiter();
    const retest = retestFromJson(signed.retest);
    if (retest.taskId !== id) throw new EnclausError(502, "the signed retest is about another task");
    const classical = await verifyRetest(retest, signed.signature, arbiter.signer).catch(() => false);
    // Every arbiter that can retest also has an ML-DSA key, so a missing PQ signature is a failure here.
    const postQuantum = arbiter.verdictPublicKeyPq ? !!signed.pqSignature && verifyRetestPq(retest, signed.pqSignature, arbiter.verdictPublicKeyPq) : null;
    const details = signed.details ? JSON.parse(await openAnyText(signed.details, await this.sealingKeys(), `retest:${id}:${retest.number}`)) : null;
    return { number: retest.number, result: retest.result, issuedAt: Number(retest.issuedAt), checked: { classical, postQuantum, ok: classical && postQuantum !== false }, details };
  }

  /** Repeats a call while the enclave starts (503, nothing used). A run that got no answer in time is not repeated. */
  private async whileArbiterStarts<T>(waitSeconds: number, call: () => Promise<T>): Promise<T> {
    const started = Date.now();
    for (;;) {
      try {
        return await call();
      } catch (error) {
        const starting = error instanceof EnclausError && error.status === 503 && !/did not answer in time/.test(error.message);
        if (!starting || Date.now() - started > waitSeconds * 1000) throw error;
        await sleep(15_000);
      }
    }
  }

  // ---------------------------------------------------------------- paid Kestrel scans

  /**
   * Step 1 of a paid scan: what it costs, before anything is signed or sent. pay "usdg" is 0.10 USDG on
   * Robinhood Chain; "base" or "arbitrum" pays in USDC there and NEAR Intents delivers the USDG (their fee is
   * in the quoted amount; a quote is valid for about 5 minutes). A source that cannot be scanned is refused here.
   */
  quotePaidScan(input: ScanInput, pay: PayWith = "usdg"): Promise<ScanQuote> {
    return quoteScan(this.paidScanDeps, input, pay);
  }

  /**
   * Step 2: pays the quote if its amount is at most maxAmount (atomic units, 6 decimals) and returns the scan.
   * Cross-chain: one USDC transfer from this wallet (it needs some ETH on that chain for gas), then waits for
   * delivery; if it takes longer than waitMs the result is { status: "pending", resume } and resumePaidScan
   * picks it up later. Never pay a pending quote again. Charged per scan, found or not. Not an audit.
   */
  payScan(quote: ScanQuote, options: { maxAmount: bigint; waitMs?: number }): Promise<PaidScanOutcome> {
    return payScan(this.paidScanDeps, quote, options);
  }

  resumePaidScan(resume: { quote: ScanQuote; transactionId: Hex }, waitMs?: number): Promise<PaidScanOutcome> {
    return resumePaidScan(this.paidScanDeps, resume, waitMs);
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
  async freeScan(input: ScanInput): Promise<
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
   * The scan also does not test whether the spender can misuse an allowance: approve only the amount needed, and
   * revoke it after use.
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

// Bull agreements on Robinhood Chain, used as Enclaus's escrow.
//
// One agreement per task: the requester (payer) locks USDG for the worker (payee) with exactly one
// condition, "the arbiter attests". Then:
//   condition true  -> arbiter sends attest(id, 0), anyone sends release(id): worker paid
//   deadline passed -> anyone sends refund(id): requester refunded
//
// Creating an agreement needs a fee quote signed by Bull's server, so the create transactions come
// from Bull's API. That API is treated as untrusted: every transaction it returns is decoded and
// compared with what we asked for, field by field, before anyone signs it. Attest, release and
// refund are plain contract calls encoded here.
//
// Contracts are unaudited (Bull's own trust page, checked 2026-11-30), so amounts are capped.

import {
  type Address,
  type Hex,
  type TransactionReceipt,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseUnits,
  toHex,
} from "viem";

export const ROBINHOOD_CHAIN_ID = 4663;
export const BULL = {
  api: "https://www.bull.family/api/v1",
  /** Bull's current agreement contract on Robinhood Chain (bull.family/llms.txt, 2026-12-01). New agreements go here. */
  agreement: "0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed",
} as const satisfies { api: string; agreement: Address };
/**
 * Every Bull agreement contract we have used, newest first. Agreements stay on the contract they
 * were created on, so release, refund and receipt reads accept any of these (same ABI, checked).
 */
export const BULL_AGREEMENTS: readonly Address[] = [BULL.agreement, "0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6"];
const isBullAgreement = (address: Address) => BULL_AGREEMENTS.some((known) => isAddressEqual(known, address));
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const USDG_DECIMALS = 6;
/** Pilot cap per task while the escrow is unaudited. */
export const MAX_BOUNTY_USDG = "50";
/** Bull's condition kind for "attest by", as its API encodes it. Checked against a recorded response. */
export const CONDITION_ATTEST = 1;

export const AGREEMENT_ABI = parseAbi([
  "function createAgreement((address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,(uint8 kind,address target,bytes data,uint256 value)[] conditions) p,(uint256 feeWei,uint64 expiry,bytes sig) q) payable returns (uint256)",
  "function attest(uint256 id,uint256 index)",
  "function release(uint256 id)",
  "function refund(uint256 id)",
  "event AgreementCreated(uint256 indexed id, address indexed payer, address indexed payee, address asset, uint256 amount, uint64 expiry, bytes32 termsHash)",
]);
const ERC20_ABI = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);

export interface Tx {
  to: Address;
  data: Hex;
  value: bigint;
}

export interface AgreementRequest {
  payer: Address;
  payee: Address;
  arbiter: Address;
  amountUsdg: string;
  /** Our terms commitment (packages/core termsCommitment). */
  commitment: Hex;
  expiryHours: number;
}

export interface PreparedAgreement {
  /** approve USDG, then createAgreement. Send in order from the payer. */
  steps: [Tx, Tx];
  termsHash: Hex;
  expiresAt: bigint;
  feeWei: bigint;
}

export class EscrowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EscrowError";
  }
}

/** The text sent to Bull as the agreement terms. Bull stores keccak256 of it on chain. */
export function bullTermsText(commitment: Hex): string {
  if (!/^0x[0-9a-f]{64}$/.test(commitment)) throw new EscrowError("commitment must be 32 bytes of lowercase hex");
  return `enclaus:${commitment}`;
}

export function expectedTermsHash(commitment: Hex): Hex {
  return keccak256(toHex(bullTermsText(commitment)));
}

export function amountUnits(amountUsdg: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(amountUsdg)) throw new EscrowError("amount must be a positive decimal with at most 6 places");
  const units = parseUnits(amountUsdg, USDG_DECIMALS);
  if (units <= 0n) throw new EscrowError("amount must be more than 0");
  if (units > parseUnits(MAX_BOUNTY_USDG, USDG_DECIMALS)) throw new EscrowError(`amount is above the pilot cap of ${MAX_BOUNTY_USDG} USDG`);
  return units;
}

/** The JSON body for Bull's POST /agreements. */
export function bullRequestBody(request: AgreementRequest) {
  amountUnits(request.amountUsdg);
  if (!Number.isInteger(request.expiryHours) || request.expiryHours < 1 || request.expiryHours > 24 * 30) {
    throw new EscrowError("expiryHours must be 1 to 720");
  }
  return {
    chain: "robinhood",
    payer: request.payer,
    payee: request.payee,
    asset: "usdg",
    amount: request.amountUsdg,
    expiryHours: request.expiryHours,
    terms: bullTermsText(request.commitment),
    conditions: [{ type: "attest", by: request.arbiter }],
  };
}

/**
 * Checks a response from Bull's POST /agreements against our request and returns the two
 * transactions to send. Throws EscrowError on any mismatch: wrong contract, wrong token, wrong
 * spender or amount, wrong payee, extra or different conditions, wrong terms hash, a fee above
 * `maxFeeWei`, or an expiry outside what we asked for.
 */
export function verifyBullAgreement(response: unknown, request: AgreementRequest, options: { maxFeeWei: bigint; now: bigint }): PreparedAgreement {
  const body = response as { chainId?: number; agreement?: string; steps?: { transaction?: { to?: string; data?: string; value?: string | number } }[] };
  const fail = (why: string): never => {
    throw new EscrowError(`Bull's response does not match the request: ${why}`);
  };
  if (body?.chainId !== ROBINHOOD_CHAIN_ID) fail("wrong chain");
  if (!body.agreement || !isAddressEqual(body.agreement as Address, BULL.agreement)) fail("unexpected agreement contract");
  if (!Array.isArray(body.steps) || body.steps.length !== 2) fail("expected exactly two steps (approve, createAgreement)");

  const amount = amountUnits(request.amountUsdg);
  const [approveStep, createStep] = body.steps!.map((step) => step.transaction);
  if (!approveStep?.to || !approveStep.data || !createStep?.to || !createStep.data) fail("a step has no transaction");

  // 1. approve: USDG, spender = the agreement contract, exactly the amount, no ETH attached.
  if (!isAddressEqual(approveStep!.to as Address, USDG)) fail("step 1 is not sent to USDG");
  if (BigInt(approveStep!.value ?? 0) !== 0n) fail("step 1 sends ETH");
  const approve = decodeFunctionData({ abi: ERC20_ABI, data: approveStep!.data as Hex });
  if (approve.functionName !== "approve") fail("step 1 is not approve");
  const [spender, approved] = approve.args as [Address, bigint];
  if (!isAddressEqual(spender, BULL.agreement)) fail("step 1 approves another spender");
  if (approved !== amount) fail("step 1 approves another amount");

  // 2. createAgreement: our payee, USDG, the amount, our terms hash, one attest condition by our arbiter.
  if (!isAddressEqual(createStep!.to as Address, BULL.agreement)) fail("step 2 is not sent to the agreement contract");
  const create = decodeFunctionData({ abi: AGREEMENT_ABI, data: createStep!.data as Hex });
  if (create.functionName !== "createAgreement") fail("step 2 is not createAgreement");
  const [params, quote] = create.args as unknown as [
    { payee: Address; asset: Address; amount: bigint; expiry: bigint; termsHash: Hex; conditions: readonly { kind: number; target: Address; data: Hex; value: bigint }[] },
    { feeWei: bigint; expiry: bigint; sig: Hex },
  ];
  if (!isAddressEqual(params.payee, request.payee)) fail("wrong payee");
  if (!isAddressEqual(params.asset, USDG)) fail("wrong asset");
  if (params.amount !== amount) fail("wrong amount");
  if (params.termsHash !== expectedTermsHash(request.commitment)) fail("terms hash is not our commitment");
  if (params.conditions.length !== 1) fail("expected exactly one condition");
  const [condition] = params.conditions;
  if (condition.kind !== CONDITION_ATTEST || !isAddressEqual(condition.target, request.arbiter) || condition.data !== "0x" || condition.value !== 0n) {
    fail("the condition is not 'attest by our arbiter'");
  }
  const expectedExpiry = options.now + BigInt(request.expiryHours * 3600);
  if (params.expiry < expectedExpiry - 600n || params.expiry > expectedExpiry + 600n) fail("expiry is not what we asked for");

  // The protocol fee is paid in ETH as the transaction value and must match the signed quote.
  const value = BigInt(createStep!.value ?? 0);
  if (value !== quote.feeWei) fail("ETH sent differs from the quoted fee");
  if (quote.feeWei > options.maxFeeWei) fail("fee is above our limit");

  return {
    steps: [
      { to: USDG, data: approveStep!.data as Hex, value: 0n },
      { to: BULL.agreement, data: createStep!.data as Hex, value },
    ],
    termsHash: params.termsHash,
    expiresAt: params.expiry,
    feeWei: quote.feeWei,
  };
}

/** Asks Bull to build the create transactions, then verifies them. Network call to bull.family. */
export async function prepareAgreement(request: AgreementRequest, options: { maxFeeWei: bigint; now: bigint; fetchImpl?: typeof fetch }): Promise<PreparedAgreement> {
  const response = await (options.fetchImpl ?? fetch)(`${BULL.api}/agreements`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(bullRequestBody(request)),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new EscrowError(`Bull API ${response.status}: ${(body as { error?: string }).error ?? "error"}`);
  return verifyBullAgreement(body, request, options);
}

/** The contract an agreement lives on, checked against the known list (never an arbitrary address). */
function knownContract(contract: Address): Address {
  if (!isBullAgreement(contract)) throw new EscrowError(`${contract} is not a Bull agreement contract we use`);
  return contract;
}
export const attestTx = (id: bigint, contract: Address = BULL.agreement): Tx => ({ to: knownContract(contract), data: encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "attest", args: [id, 0n] }), value: 0n });
export const releaseTx = (id: bigint, contract: Address = BULL.agreement): Tx => ({ to: knownContract(contract), data: encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "release", args: [id] }), value: 0n });
export const refundTx = (id: bigint, contract: Address = BULL.agreement): Tx => ({ to: knownContract(contract), data: encodeFunctionData({ abi: AGREEMENT_ABI, functionName: "refund", args: [id] }), value: 0n });

export interface CreatedAgreement {
  id: bigint;
  payer: Address;
  payee: Address;
  asset: Address;
  amount: bigint;
  expiry: bigint;
  termsHash: Hex;
  /** The Bull contract the agreement lives on. */
  contract: Address;
}

/** Reads every field of the AgreementCreated event from a createAgreement receipt. */
export function createdAgreementFromReceipt(receipt: TransactionReceipt): CreatedAgreement {
  if (receipt.status !== "success") throw new EscrowError("the transaction reverted");
  for (const log of receipt.logs) {
    if (!isBullAgreement(log.address)) continue;
    try {
      const event = decodeEventLog({ abi: AGREEMENT_ABI, data: log.data, topics: log.topics });
      if (event.eventName === "AgreementCreated") return { ...event.args, contract: getAddress(log.address) } as CreatedAgreement;
    } catch {
      // another event of this contract
    }
  }
  throw new EscrowError("no AgreementCreated event in this receipt");
}

/**
 * Checks an on-chain agreement against the task: same payer, payee, USDG amount and terms hash.
 * The server runs this before marking a task as locked, so a requester cannot claim a lock that
 * pays someone else or less.
 */
export function verifyCreatedAgreement(created: CreatedAgreement, expected: { payer: Address; payee: Address; amountUsdg: string; commitment: Hex }): void {
  const fail = (why: string): never => {
    throw new EscrowError(`the agreement on chain does not match the task: ${why}`);
  };
  if (!isAddressEqual(created.payer, expected.payer)) fail("payer");
  if (!isAddressEqual(created.payee, expected.payee)) fail("payee");
  if (!isAddressEqual(created.asset, USDG)) fail("asset");
  if (created.amount !== amountUnits(expected.amountUsdg)) fail("amount");
  if (created.termsHash !== expectedTermsHash(expected.commitment)) fail("terms hash");
}

/**
 * Checks what the AgreementCreated event leaves out: the release condition and the expiry. A
 * requester could otherwise call createAgreement directly with another attester (so our arbiter's
 * attest reverts) or an expiry of minutes (so they refund before the worker is paid) and still pass
 * verifyCreatedAgreement. Reads the createAgreement call itself, so the lock must be a direct call
 * to Bull's contract (what /lock/prepare returns); a call through a contract wallet is refused.
 */
export function verifyAgreementCall(
  tx: { to: Address | null; input: Hex },
  created: CreatedAgreement,
  expected: { arbiter: Address; minExpiry: bigint },
): void {
  const fail = (why: string): never => {
    throw new EscrowError(`the lock transaction does not match the task: ${why}`);
  };
  if (!tx.to || !isAddressEqual(tx.to, created.contract)) fail("send createAgreement straight to Bull's contract from your wallet (not through another contract)");
  let call: ReturnType<typeof decodeFunctionData<typeof AGREEMENT_ABI>> | undefined;
  try {
    call = decodeFunctionData({ abi: AGREEMENT_ABI, data: tx.input });
  } catch {
    fail("it is not a createAgreement call");
  }
  if (call!.functionName !== "createAgreement") fail("it is not a createAgreement call");
  const [params] = call!.args as unknown as [{ payee: Address; amount: bigint; expiry: bigint; termsHash: Hex; conditions: readonly { kind: number; target: Address; data: Hex; value: bigint }[] }];
  // The call must be the one that made this event (one createAgreement per transaction).
  if (!isAddressEqual(params.payee, created.payee) || params.amount !== created.amount || params.termsHash !== created.termsHash || params.expiry !== created.expiry) fail("the call and the event differ");
  if (params.conditions.length !== 1) fail("expected exactly one condition");
  const [condition] = params.conditions;
  if (condition.kind !== CONDITION_ATTEST || !isAddressEqual(condition.target, expected.arbiter) || condition.data !== "0x" || condition.value !== 0n) fail("the condition is not 'attest by our arbiter'");
  if (created.expiry < expected.minExpiry) fail("the agreement expires before the task's deadline");
}

/** Reads the agreement id from the createAgreement receipt. */
export function agreementIdFromReceipt(receipt: TransactionReceipt): bigint {
  for (const log of receipt.logs) {
    if (!isBullAgreement(log.address)) continue;
    try {
      const event = decodeEventLog({ abi: AGREEMENT_ABI, data: log.data, topics: log.topics });
      if (event.eventName === "AgreementCreated") return event.args.id;
    } catch {
      // another event of this contract
    }
  }
  throw new EscrowError("no AgreementCreated event in this receipt");
}

const USDG_TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

/**
 * Checks a refund on chain: the transaction called refund(agreementId) on Bull's contract, it
 * succeeded, and its receipt shows the USDG going from Bull back to the payer (Bull emits no refund
 * event of its own, so the token transfer is the proof). Anyone may send a refund after expiry;
 * the money always goes to the payer.
 */
export function verifyRefund(
  tx: { to: Address | null; input: Hex },
  receipt: TransactionReceipt,
  expected: { agreementId: bigint; payer: Address; amountUsdg: string; contract?: Address },
): void {
  const contract = knownContract(expected.contract ?? BULL.agreement);
  const fail = (why: string): never => {
    throw new EscrowError(`not a refund of this task's agreement: ${why}`);
  };
  if (receipt.status !== "success") fail("the transaction reverted");
  if (!tx.to || !isAddressEqual(tx.to, contract)) fail("not sent to Bull's agreement contract for this task");
  let call;
  try {
    call = decodeFunctionData({ abi: AGREEMENT_ABI, data: tx.input });
  } catch {
    fail("not a Bull call");
  }
  if (call!.functionName !== "refund" || (call!.args as readonly [bigint])[0] !== expected.agreementId) fail("not refund of this agreement");
  const amount = amountUnits(expected.amountUsdg);
  const paidBack = receipt.logs.some((log) => {
    if (!isAddressEqual(log.address, USDG)) return false;
    try {
      const event = decodeEventLog({ abi: USDG_TRANSFER, data: log.data, topics: log.topics });
      return isAddressEqual(event.args.from, contract) && isAddressEqual(event.args.to, expected.payer) && event.args.value === amount;
    } catch {
      return false;
    }
  });
  if (!paidBack) fail("no USDG transfer back to the payer");
}

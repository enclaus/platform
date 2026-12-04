// Holder-only contests (starter-tasks/README.md, tier B). A contest can require the submitting wallet to
// hold a minimum of the Enclaus token at the moment it submits. Reading the contract and condition stays
// open to everyone: the terms are public so anyone can check them against the commitment. The gate limits
// who may enter, not who may read.
//
// This is an app-level rule in the Worker, like TOKEN_ACCESS_MIN. It is not on chain and not in the enclave,
// and it reads the balance of the signing wallet only. The balance is a snapshot at submit time, so tokens
// can be moved between wallets; that is acceptable for small bounties.
import { type Address, formatUnits, parseUnits } from "viem";
import { type TokenFacts, tokenFacts } from "./access";
import { ApiError } from "./api";
import { tokenAddress, tokenBuyUrl } from "./token";

const MAX_DECIMALS = 18;

/** A posted minimum, checked: whole tokens as a plain decimal, above zero. Undefined when none was given. */
export function parseHolderMin(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !new RegExp(`^\\d{1,15}(\\.\\d{1,${MAX_DECIMALS}})?$`).test(raw)) {
    throw new ApiError(400, "holderMin must be a plain decimal string of whole tokens, for example \"1000000\"");
  }
  if (parseUnits(raw, MAX_DECIMALS) === 0n) throw new ApiError(400, "holderMin must be above zero");
  return raw;
}

export type GateDecision = { ok: true } | { ok: false; status: 403 | 503; message: string };

/**
 * The decision, pure so it can be tested without a chain.
 * `facts` is null when the balance could not be read; `tokenConfigured` is false while TOKEN_ADDRESS is unset.
 * Failing to verify is a 503 (try again, nothing was used), never a 403 that tells a holder they do not hold.
 */
export function decideHolderGate(holderMin: string | null, tokenConfigured: boolean, facts: TokenFacts | null, buyUrl: string | null = null): GateDecision {
  if (!holderMin) return { ok: true };
  if (!tokenConfigured) return { ok: false, status: 503, message: "this contest is for token holders, but the token is not set up on this server yet; nothing was used" };
  if (!facts) return { ok: false, status: 503, message: "could not read your token balance right now; nothing was used, try again in a minute" };
  if (facts.balance >= parseUnits(holderMin, facts.decimals)) return { ok: true };
  return {
    ok: false,
    status: 403,
    message: `this contest is for holders: hold at least ${holderMin} ${facts.symbol} in the wallet you sign in with to enter (it holds ${formatUnits(facts.balance, facts.decimals)}). Reading the code is open to everyone.${buyUrl ? ` Get ${facts.symbol}: ${buyUrl}` : ""}`,
  };
}

/** Throws the API error for a wallet that may not enter. Reads the chain only when the contest has a minimum. */
export async function assertHolderAccess(holderMin: string | null, wallet: Address): Promise<void> {
  if (!holderMin) return;
  const token = tokenAddress();
  const decision = decideHolderGate(holderMin, token !== null, token ? await tokenFacts(token, wallet) : null, tokenBuyUrl());
  if (!decision.ok) throw new ApiError(decision.status, decision.message);
}

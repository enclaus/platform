// Holder-only contests (starter-tasks/README.md, tier B). A contest can require the submitting wallet to
// hold a minimum of the Enclaus token at the moment it submits. Reading the contract and condition stays
// open to everyone: the terms are public so anyone can check them against the commitment. The gate limits
// who may enter, not who may read.
//
// This is an app-level rule in the Worker, like TOKEN_ACCESS_MIN. It is not on chain and not in the enclave,
// and it reads the balance of the signing wallet only. Since 2026-12-04 the wallet must also have held the
// minimum for HOLD_HOURS: the first winner bought the tokens minutes before submitting and sold them minutes
// after, so a balance at the moment of submitting proved nothing. The history is sampled (lib/hold-history.ts),
// not continuous, so tokens moved around the samples are not caught; that is acceptable for small bounties.
import { type Address, formatUnits, parseUnits } from "viem";
import { type TokenFacts, tokenFacts } from "./access";
import { ApiError } from "./api";
import { chainClient } from "./chain";
import { type Holding, holdChainFrom, readHoldingProfile } from "./hold-history";
import { HOLD_HOURS } from "./task-view";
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
    message: `this contest is for holders: hold at least ${holderMin} ${facts.symbol} in the wallet you sign in with for ${HOLD_HOURS} hours before you enter (it holds ${formatUnits(facts.balance, facts.decimals)} now). Reading the code is open to everyone.${buyUrl ? ` Get ${facts.symbol}: ${buyUrl}` : ""}`,
  };
}

/**
 * The hold rule, pure: the wallet holds the minimum now, and the lowest balance sampled over the last `hours` hours
 * was at least the minimum too. `holding` is null when the history could not be read, which is a 503 (try again,
 * nothing was used), never a 403 that tells a holder they did not hold.
 */
export function decideHoldGate(holderMin: string, facts: TokenFacts, holding: Pick<Holding, "lowest"> | null, hours: number, buyUrl: string | null = null): GateDecision {
  if (!holding) return { ok: false, status: 503, message: "could not check how long this wallet has held the token right now; nothing was used, try again in a minute" };
  if (holding.lowest >= parseUnits(holderMin, facts.decimals)) return { ok: true };
  return {
    ok: false,
    status: 403,
    message: `this contest is for holders who have kept at least ${holderMin} ${facts.symbol} in the wallet you sign in with for ${hours} hours: this wallet was lower at some point in that time (lowest ${formatUnits(holding.lowest, facts.decimals)}). Hold the tokens for ${hours} hours, then enter. Reading the code is open to everyone.${buyUrl ? ` Get ${facts.symbol}: ${buyUrl}` : ""}`,
  };
}

/**
 * Throws the API error for a wallet that may not enter. Reads the chain only when the contest has a minimum: first the
 * balance now (one read; a wallet that does not hold stops here), then, only for a wallet that does, the history.
 */
export async function assertHolderAccess(holderMin: string | null, wallet: Address): Promise<void> {
  if (!holderMin) return;
  const token = tokenAddress();
  const facts = token ? await tokenFacts(token, wallet) : null;
  const now = decideHolderGate(holderMin, token !== null, facts, tokenBuyUrl());
  if (!now.ok) throw new ApiError(now.status, now.message);
  if (!token || !facts) return; // unreachable: a passing decision needs both
  let holding: Holding | null = null;
  try {
    holding = await readHoldingProfile(holdChainFrom(chainClient()), token, wallet, HOLD_HOURS * 3600);
  } catch {
    // chain unreachable or the history unreadable: decideHoldGate answers 503
  }
  const held = decideHoldGate(holderMin, facts, holding, HOLD_HOURS, tokenBuyUrl());
  if (!held.ok) throw new ApiError(held.status, held.message);
}

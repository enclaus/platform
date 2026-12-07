// The search: try candidate exploits, cheapest ideas first, and keep the first one the local check
// confirms. The check is the same code the arbiter runs (compile, two fresh chains, condition), so
// a hit here is a hit there.

import type { Condition } from "@enclaus/core";
import { type Verdict, checkTask, checkTaskAny } from "@enclaus/runner";
import { type Profile, generateExploit, profileLabel } from "./generate.ts";
import { type TargetFunction, attackSurface } from "./surface.ts";

export interface SearchInput {
  source: string;
  scenarioEth: string;
  condition: Condition;
  /**
   * Optional: several conditions, checked together around each candidate (the condition above is
   * ignored then). For callers that do not know exactly what "broken" means for this contract.
   */
  conditions?: Condition[];
  /**
   * Conditions that were guessed, not asked for. A hit on one that a plain payment could explain (see
   * paymentCouldExplain) counts only if the same calls also make it true while paying nothing.
   */
  guessed?: Condition[];
  /** Stop after this many candidates (default 40). */
  maxCandidates?: number;
  /** Stop after this long (default 10 minutes). */
  timeBudgetMs?: number;
  onTry?: (index: number, label: string, outcome: Verdict["outcome"]) => void;
}

export interface SearchResult {
  found: boolean;
  exploitSource?: string;
  profile?: string;
  tried: number;
  durationMs: number;
  surface: TargetFunction[];
  /** Why the search ended without a hit, when it did. */
  reason?: string;
  /** The condition the exploit made true. */
  condition?: Condition;
}

/** Role getters whose holder is meant to be fixed: taking one is a finding even when it costs something. */
const PRIVILEGED_ROLE = /(owner|admin|govern|controller|operator|guardian|manager|authority|minter|master|deployer|treasur|implementation|oracle|keeper|pauser|upgrade)/i;

/**
 * True when "paid and got it" is ordinary behaviour for this condition: holding more of a token (a deposit or a purchase
 * gives you tokens), or becoming something like highestBidder or king. ETH coming back is not: that is already measured
 * as a gain over what was paid.
 */
export function paymentCouldExplain(condition: Condition): boolean {
  if (condition.template === "funds-leave") return condition.asset.kind === "erc20";
  return condition.template === "role-taken" && !PRIVILEGED_ROLE.test(condition.getter);
}

/** Candidate profiles in the order they are tried. Plain calls first, re-entry last. */
export function candidateProfiles(surface: TargetFunction[]): Profile[] {
  const profiles: Profile[] = [];
  const valueFor = { ether: "ether", one: "tiny", small: "small" } as const;
  for (const repeat of [1, 20]) {
    for (const address of ["self", "dead"] as const) {
      for (const amount of ["ether", "one", "small"] as const) {
        profiles.push({ address, amount, value: valueFor[amount], repeat, reentry: null });
      }
    }
    // Spend someone else's balance: transferFrom(deployer, attacker, amount) without an allowance check.
    if (repeat === 1) {
      for (const amount of ["ether", "one", "small"] as const) {
        profiles.push({ address: "holder", amount, value: valueFor[amount], repeat, reentry: null });
      }
    }
  }
  // Re-entry: deposit 1 ETH, then call one function and call it again whenever it pays us.
  for (const fn of surface.filter((f) => !f.payable)) {
    profiles.push({ address: "self", amount: "ether", value: "ether", repeat: 1, reentry: fn });
  }
  return profiles;
}

export async function searchExploit(input: SearchInput): Promise<SearchResult> {
  const started = Date.now();
  const maxCandidates = input.maxCandidates ?? 40;
  const budget = input.timeBudgetMs ?? 10 * 60_000;
  const surface = await attackSurface(input.source);
  if (surface.length === 0) return { found: false, tried: 0, durationMs: Date.now() - started, surface, reason: "no state-changing functions Kestrel can call" };

  let tried = 0;
  for (const profile of candidateProfiles(surface).slice(0, maxCandidates)) {
    if (Date.now() - started > budget) return { found: false, tried, durationMs: Date.now() - started, surface, reason: "time budget used up" };
    let exploitSource = generateExploit(surface, profile);
    let label = profileLabel(profile);
    const target = { kind: "source" as const, source: input.source, scenarioEth: input.scenarioEth };
    let open = input.conditions?.length ? input.conditions : [input.condition];
    let verdict: Verdict & { condition?: Condition } = input.conditions?.length
      ? await checkTaskAny({ target, conditions: open, exploitSource })
      : { ...(await checkTask({ target, condition: input.condition, exploitSource })), condition: input.condition };
    // A guessed condition that paying could explain must also hold when nothing is paid; otherwise it is set aside
    // for this candidate and the other conditions are still read.
    while (verdict.outcome === "condition-true") {
      const hit = verdict.condition ?? input.condition;
      const key = JSON.stringify(hit);
      if (!paymentCouldExplain(hit) || !input.guessed?.some((c) => JSON.stringify(c) === key)) break;
      const free: Profile = { ...profile, value: "none" };
      const freeSource = generateExploit(surface, free);
      const freeVerdict = await checkTaskAny({ target, conditions: [hit], exploitSource: freeSource });
      if (freeVerdict.outcome === "condition-true") {
        exploitSource = freeSource;
        label = profileLabel(free);
        verdict = freeVerdict;
        break;
      }
      open = open.filter((c) => JSON.stringify(c) !== key);
      verdict = open.length ? await checkTaskAny({ target, conditions: open, exploitSource }) : { ...freeVerdict, outcome: "condition-false" };
    }
    tried++;
    input.onTry?.(tried, label, verdict.outcome);
    if (verdict.outcome === "condition-true") {
      return { found: true, exploitSource, profile: label, tried, durationMs: Date.now() - started, surface, condition: verdict.condition ?? input.condition };
    }
    // A broken task stays broken whatever we try.
    if (verdict.outcome === "invalid-task") return { found: false, tried, durationMs: Date.now() - started, surface, reason: verdict.message };
  }
  return { found: false, tried, durationMs: Date.now() - started, surface, reason: "no candidate made the condition true" };
}

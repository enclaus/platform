// The search: try candidate exploits, cheapest ideas first, and keep the first one the local check
// confirms. The check is the same code the arbiter runs (compile, two fresh chains, condition), so
// a hit here is a hit there.

import type { Condition } from "@enclaus/core";
import { type Verdict, checkTask } from "@enclaus/runner";
import { type Profile, generateExploit, profileLabel } from "./generate.ts";
import { type TargetFunction, attackSurface } from "./surface.ts";

export interface SearchInput {
  source: string;
  scenarioEth: string;
  condition: Condition;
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
    const exploitSource = generateExploit(surface, profile);
    const verdict = await checkTask({ target: { kind: "source", source: input.source, scenarioEth: input.scenarioEth }, condition: input.condition, exploitSource });
    tried++;
    input.onTry?.(tried, profileLabel(profile), verdict.outcome);
    if (verdict.outcome === "condition-true") {
      return { found: true, exploitSource, profile: profileLabel(profile), tried, durationMs: Date.now() - started, surface };
    }
    // A broken task stays broken whatever we try.
    if (verdict.outcome === "invalid-task") return { found: false, tried, durationMs: Date.now() - started, surface, reason: verdict.message };
  }
  return { found: false, tried, durationMs: Date.now() - started, surface, reason: "no candidate made the condition true" };
}

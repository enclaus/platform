// The search: try candidate exploits, cheapest ideas first, and keep the first one the local check
// confirms. The check is the same code the arbiter runs (compile, two fresh chains, condition), so
// a hit here is a hit there.

import type { Condition } from "@enclaus/core";
import { type Verdict, checkTask, checkTaskAny, prebuildExploits, probeStorage } from "@enclaus/runner";
import { type Profile, generateExploit, profileLabel } from "./generate.ts";
import type { Address } from "viem";
import { type TargetFunction, attackSurface } from "./surface.ts";
import { type AiReport, type AiStepOptions, runAiStep } from "./ai/step.ts";

export interface SearchInput {
  /** The target's Solidity source, for the attack surface and (unless forkTarget is set) the run. */
  source?: string;
  /** Pre-built surface (e.g. from a deployed contract's ABI); skips compiling `source` for the surface. */
  surface?: TargetFunction[];
  /** Run candidates on a fork of a deployed contract instead of deploying `source` as a Scenario. */
  forkTarget?: { rpcUrl: string; blockNumber: bigint; address: Address };
  scenarioEth?: string;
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
  onTry?: (index: number, label: string, outcome: Verdict["outcome"] | "rejected" | "setup-reverted") => void;
  /**
   * Optional AI step, run only when the fixed search finds nothing or the setup cannot be deployed.
   * Without it, a setup whose deployment reverts throws, as before.
   */
  ai?: AiStepOptions;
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
  /** Which part found the exploit. */
  via?: "fixed" | "ai";
  /**
   * Set when the hit needed a Scenario the model wrote (the given setup could not deploy). Report it as
   * "found with an AI-written setup: check the setup", never as a plain hit.
   */
  scenarioSource?: string;
  /** What the AI step did (model, calls, tokens, cost), when it ran or was skipped. */
  ai?: AiReport;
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
  // Payable functions last: old banks mark their withdraw (`Collect`, `CashOut`) payable (2026-12-08).
  for (const fn of [...surface.filter((f) => !f.payable), ...surface.filter((f) => f.payable)]) {
    profiles.push({ address: "self", amount: "ether", value: "ether", repeat: 1, reentry: fn });
  }
  return profiles;
}

export async function searchExploit(input: SearchInput): Promise<SearchResult> {
  const fixed = await fixedSearch(input);
  if (fixed.found || !input.ai || fixed.surface.length === 0) return fixed.found ? { ...fixed, via: "fixed" } : fixed;
  // A broken task (target does not compile, condition already true) stays broken; only "nothing found"
  // and "the setup could not be deployed" go on to the AI step.
  const setupFailed = fixed.reason === SETUP_REVERTED;
  if (!setupFailed && fixed.reason !== NOTHING_FOUND && fixed.reason !== TIME_USED) return fixed;
  const ai = await runAiStep({
    ...input.ai,
    preparedSource: input.source ?? "",
    setupFailed,
    scenarioEth: input.scenarioEth ?? "0",
    conditions: input.conditions?.length ? input.conditions : [input.condition],
    guessed: input.guessed,
    surface: fixed.surface,
    paymentCouldExplain,
    onTry: input.onTry ? (index, label, outcome) => input.onTry!(fixed.tried + index, label, outcome) : undefined,
  });
  const { found, exploitSource, scenarioSource, condition, targetSource, ...report } = ai;
  void targetSource;
  const tried = fixed.tried + ai.candidates;
  const durationMs = fixed.durationMs + ai.durationMs;
  if (found) return { ...fixed, found, exploitSource, condition, tried, durationMs, via: "ai", profile: `ai:${ai.model}`, reason: undefined, ai: report, ...(scenarioSource ? { scenarioSource } : {}) };
  return { ...fixed, tried, durationMs, ai: report, reason: setupFailed ? `${fixed.reason}; ${ai.reason ?? "AI step found nothing"}` : fixed.reason };
}

/** How many storage slots are read, and how many distinct non-zero words become candidates. */
const STORAGE_SLOTS = 16;
const MAX_STORAGE_PROFILES = 6;
const FIXED_BYTES = /^bytes([1-9]|[12][0-9]|3[0-2])$/;

/**
 * A function whose fixed bytes are a signature, not a secret: ERC-20 permit, or any (uint8 v, bytes32 r, bytes32 s).
 * Storage never holds a valid signature, so these alone do not justify a probe (almost every modern token has permit).
 */
export function takesSignature(fn: TargetFunction): boolean {
  if (/^permit$/i.test(fn.name)) return true;
  return fn.inputs.some((type, i) => type === "uint8" && fn.inputs[i + 1] === "bytes32" && fn.inputs[i + 2] === "bytes32");
}

/**
 * One extra candidate per distinct non-zero storage word, when some function other than a signature check
 * (see takesSignature) takes fixed-size bytes (keys, passwords, codes). Source targets only: on a fork every read would be an RPC request.
 * A probe that fails adds nothing; the normal candidates then report the problem as before.
 */
export async function storageProfiles(input: SearchInput, surface: TargetFunction[]): Promise<Profile[]> {
  const wantsBytes = surface.some((fn) => !takesSignature(fn) && fn.inputs.some((type) => FIXED_BYTES.test(type)));
  if (input.forkTarget || !input.source || !wantsBytes) return [];
  let words: `0x${string}`[];
  try {
    words = await probeStorage(input.source, input.scenarioEth ?? "0", STORAGE_SLOTS, { viaIrRetry: true });
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const profiles: Profile[] = [];
  words.forEach((raw, slot) => {
    const value = `0x${raw.slice(2).padStart(64, "0").toLowerCase()}` as `0x${string}`;
    if (/^0x0+$/.test(value) || seen.has(value) || profiles.length >= MAX_STORAGE_PROFILES) return;
    seen.add(value);
    profiles.push({ address: "self", amount: "one", value: "tiny", repeat: 1, reentry: null, word: { slot, value } });
  });
  return profiles;
}

const NOTHING_FOUND = "no candidate made the condition true";
const TIME_USED = "time budget used up";
/** Reason given when the setup (Scenario) cannot be deployed and an AI step may write one. */
export const SETUP_REVERTED = "the setup could not be deployed (deployment reverted)";

async function fixedSearch(input: SearchInput): Promise<SearchResult> {
  const started = Date.now();
  const maxCandidates = input.maxCandidates ?? 40;
  const budget = input.timeBudgetMs ?? 10 * 60_000;
  const surface = input.surface ?? await attackSurface(input.source ?? "");
  if (surface.length === 0) return { found: false, tried: 0, durationMs: Date.now() - started, surface, reason: "no state-changing functions Kestrel can call" };

  let tried = 0;
  const profiles = candidateProfiles(surface);
  // Storage words go right after the plain profiles (before re-entry), so a long re-entry list cannot crowd them out.
  profiles.splice(profiles.findIndex((p) => p.reentry) >= 0 ? profiles.findIndex((p) => p.reentry) : profiles.length, 0, ...(await storageProfiles(input, surface)));
  // Source targets: after the first check (which builds and keeps the target), build the other candidates'
  // exploits in one forge run, so each later check only deploys and runs. Not before the first check: the
  // biggest targets have time for only one candidate, and the batch would take it (chain-scan run 13).
  // Not side by side with the target build either: on 2 CPUs that slowed big targets (run 11).
  const batch = !input.forkTarget && input.source ? profiles.slice(1, maxCandidates).map((profile) => generateExploit(surface, profile)) : [];
  // The slowest check so far: a candidate that cannot finish inside the budget is not started, so the
  // search ends on time (a scan by address past its deadline is a 504 with nothing to show).
  let slowest = 0;
  for (const profile of profiles.slice(0, maxCandidates)) {
    if (tried === 1 && batch.length > 0) await prebuildExploits(batch);
    if (Date.now() - started + slowest > budget) return { found: false, tried, durationMs: Date.now() - started, surface, reason: TIME_USED };
    const checkStarted = Date.now();
    let exploitSource = generateExploit(surface, profile);
    let label = profileLabel(profile);
    const target = input.forkTarget
      ? { kind: "fork" as const, rpcUrl: input.forkTarget.rpcUrl, blockNumber: input.forkTarget.blockNumber, address: input.forkTarget.address }
      : { kind: "source" as const, source: input.source ?? "", scenarioEth: input.scenarioEth ?? "0" };
    let open = input.conditions?.length ? input.conditions : [input.condition];
    // checkTaskAny answers without runs or hashes, and nothing below reads them.
    let verdict: Pick<Verdict, "outcome" | "message" | "durationMs"> & { condition?: Condition | null };
    try {
      verdict = input.conditions?.length
        ? await checkTaskAny({ target, conditions: open, exploitSource, viaIrRetry: true, reuseTargetBuild: true })
        : { ...(await checkTask({ target, condition: input.condition, exploitSource, viaIrRetry: true, reuseTargetBuild: true })), condition: input.condition };
    } catch (error) {
      // The runner throws when the Scenario's deployment reverts. With an AI step, that is a setup the
      // model may rewrite; without one, the caller handles the error as before.
      // Fixed candidates have no constructor, so a revert while deploying is the Scenario's.
      if (input.ai && error instanceof Error && /revert/i.test(error.message)) {
        return { found: false, tried, durationMs: Date.now() - started, surface, reason: SETUP_REVERTED };
      }
      throw error;
    }
    // A guessed condition that paying could explain must also hold when nothing is paid; otherwise it is set aside
    // for this candidate and the other conditions are still read.
    while (verdict.outcome === "condition-true") {
      const hit = verdict.condition ?? input.condition;
      const key = JSON.stringify(hit);
      if (!paymentCouldExplain(hit) || !input.guessed?.some((c) => JSON.stringify(c) === key)) break;
      const free: Profile = { ...profile, value: "none" };
      const freeSource = generateExploit(surface, free);
      const freeVerdict = await checkTaskAny({ target, conditions: [hit], exploitSource: freeSource, viaIrRetry: true, reuseTargetBuild: true });
      if (freeVerdict.outcome === "condition-true") {
        exploitSource = freeSource;
        label = profileLabel(free);
        verdict = freeVerdict;
        break;
      }
      open = open.filter((c) => JSON.stringify(c) !== key);
      verdict = open.length ? await checkTaskAny({ target, conditions: open, exploitSource, viaIrRetry: true, reuseTargetBuild: true }) : { ...freeVerdict, outcome: "condition-false" };
    }
    tried++;
    // The first check also built the target, so it says nothing about the next ones.
    if (tried > 1) slowest = Math.max(slowest, Date.now() - checkStarted);
    input.onTry?.(tried, label, verdict.outcome);
    if (verdict.outcome === "condition-true") {
      return { found: true, exploitSource, profile: label, tried, durationMs: Date.now() - started, surface, condition: verdict.condition ?? input.condition };
    }
    // A broken task stays broken whatever we try.
    if (verdict.outcome === "invalid-task") return { found: false, tried, durationMs: Date.now() - started, surface, reason: verdict.message };
  }
  return { found: false, tried, durationMs: Date.now() - started, surface, reason: NOTHING_FOUND };
}

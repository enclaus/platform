// Holder benefit II, "first look": a new open task shows only to token holders (and its requester) for
// FIRST_LOOK_MINUTES (default 30) after it is published; then to every wallet. Only the public line is
// affected; sealed terms open for the approved worker as always. Off unless TOKEN_ADDRESS and
// TOKEN_FIRST_LOOK_MIN are both set. Starter tasks (posted by the STARTER_REQUESTER_KEY wallet to onboard
// new workers) are exempt. Kestrel holds no token, so it waits like any other wallet (user's decision).
//
// The guard that matters is the request route (task ids travel in links); the lists only hide.
import { type Address, getAddress, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { tokenFacts } from "./access";
import { type Db, type TaskRow, openTasks } from "./db";
import { appEnv, optionalEnv } from "./env";
import { tokenAddress } from "./token";

export interface FirstLookRules {
  token: Address;
  minTokens: string;
  seconds: number;
  /** Requesters whose tasks are never held back (lower case): the starter wallet. */
  exempt: string[];
}

export interface Viewer {
  wallet: Address | null;
  holder: boolean;
}

const DEFAULT_MINUTES = 30;
const HOLDER_CACHE_SECONDS = 600;

/** The rules from the settings, or null when first look is off. */
export function firstLookRules(): FirstLookRules | null {
  const token = tokenAddress();
  const minTokens = optionalEnv("TOKEN_FIRST_LOOK_MIN");
  if (!token || !/^\d+(\.\d+)?$/.test(minTokens)) return null;
  const minutes = Number(optionalEnv("FIRST_LOOK_MINUTES") || DEFAULT_MINUTES);
  const seconds = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60) : DEFAULT_MINUTES * 60;
  const starter = starterWallet();
  return { token, minTokens, seconds, exempt: starter ? [starter.toLowerCase()] : [] };
}

let starterCache: { key: string; address: Address | null } | null = null;

/** The starter requester's address, derived from its key (the key itself never leaves this function). */
export function starterWallet(): Address | null {
  const raw = appEnv().STARTER_REQUESTER_KEY;
  const key = typeof raw === "string" ? raw.trim() : "";
  if (starterCache?.key === key) return starterCache.address;
  let address: Address | null = null;
  try {
    if (key) address = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`).address;
  } catch {
    address = null; // malformed key: no exemption, nothing else breaks
  }
  starterCache = { key, address };
  return address;
}

/** Unix seconds when the task opens to every wallet, or null when first look does not apply to it. Pure. */
export function firstLookEnds(task: Pick<TaskRow, "state" | "requester" | "created_at">, rules: FirstLookRules | null): number | null {
  if (!rules || task.state !== "open") return null;
  if (rules.exempt.includes(task.requester.toLowerCase())) return null;
  return task.created_at + rules.seconds;
}

/** Whether this viewer must not see or request the task yet. Pure. */
export function heldBackFrom(task: Pick<TaskRow, "state" | "requester" | "created_at">, rules: FirstLookRules | null, viewer: Viewer, now: number): boolean {
  const ends = firstLookEnds(task, rules);
  if (ends === null || now >= ends) return false;
  if (viewer.holder) return false;
  return !(viewer.wallet && viewer.wallet.toLowerCase() === task.requester.toLowerCase());
}

// Per-isolate cache, so the open list does not read the chain on every page load.
const holderCache = new Map<string, { holder: boolean; until: number }>();

/** Whether the wallet holds at least the first-look amount. Chain unreachable = not a holder this time. */
export async function isFirstLookHolder(wallet: Address, rules: FirstLookRules, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const key = getAddress(wallet).toLowerCase();
  const cached = holderCache.get(key);
  if (cached && cached.until > now) return cached.holder;
  const facts = await tokenFacts(rules.token, wallet);
  if (!facts) return false; // not cached: try again on the next request
  const holder = facts.balance >= parseUnits(rules.minTokens, facts.decimals);
  holderCache.set(key, { holder, until: now + HOLDER_CACHE_SECONDS });
  return holder;
}

/**
 * The viewer for a signed-in wallet (or a signed-out visitor), for deciding on `tasks`. The chain is read only when
 * holding tokens would change the answer, that is when one of these tasks is held back from this wallet right now.
 * Worker agents poll the open list around the clock, and reading the balance on every poll used up the RPC plan's
 * monthly quota (December 2026). `holder: false` therefore means "not a holder, or it makes no difference here".
 */
export async function firstLookViewer(
  wallet: Address | null,
  rules: FirstLookRules | null,
  tasks: Pick<TaskRow, "state" | "requester" | "created_at">[],
  now = Math.floor(Date.now() / 1000),
): Promise<Viewer> {
  const viewer: Viewer = { wallet, holder: false };
  if (!rules || !wallet || !tasks.some((task) => heldBackFrom(task, rules, viewer, now))) return viewer;
  return { wallet, holder: await isFirstLookHolder(wallet, rules, now) };
}

/** Open tasks this viewer may see, each with when it opens to everyone (null = already open to all). */
export function visibleOpenTasks<T extends Pick<TaskRow, "state" | "requester" | "created_at">>(tasks: T[], rules: FirstLookRules | null, viewer: Viewer, now: number): { task: T; firstLookUntil: number | null }[] {
  return tasks
    .filter((task) => !heldBackFrom(task, rules, viewer, now))
    .map((task) => {
      const ends = firstLookEnds(task, rules);
      return { task, firstLookUntil: ends !== null && ends > now ? ends : null };
    });
}

/** "14:30 UTC" for a unix time. */
export function utcClock(unixSeconds: number): string {
  return `${new Date(unixSeconds * 1000).toISOString().slice(11, 16)} UTC`;
}

/** The open task list as this wallet may see it (the work page, the dashboard, GET /api/tasks?view=open). */
export async function openTasksFor(db: Db, wallet: Address | null): Promise<{ task: TaskRow; firstLookUntil: number | null }[]> {
  const rules = firstLookRules();
  const tasks = await openTasks(db);
  const now = Math.floor(Date.now() / 1000);
  return visibleOpenTasks(tasks, rules, await firstLookViewer(wallet, rules, tasks, now), now);
}

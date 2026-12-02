// Holder benefit III, "steer Kestrel": each week (Monday 00:00 UTC to the next Monday) token holders vote on
// the next bug class Kestrel learns. One token is one vote, weighed at the balance in the last block before
// the close, so tokens moved between wallets before the close count once. The ballot is a fixed list in code:
// no free text, so nobody can put a live contract on it. Learning the winner is our engineering work after the
// vote (status kept in BUILD_STATUS below).
//
// Off unless TOKEN_ADDRESS and STEER_START (the first week's Monday, YYYY-MM-DD) are both set.
import { type Address, createPublicClient, defineChain, getAddress, http, isAddress, parseAbi } from "viem";
import { lastBlockBefore } from "./chain-block";
import type { Db } from "./db";

export const WEEK_SECONDS = 604_800;
const MONDAY_OFFSET = 4 * 86_400; // 1970-01-01 was a Thursday; 1970-01-05 the first Monday

export interface BallotItem {
  id: string;
  title: string;
  text: string;
}

/** Bug classes Kestrel cannot break yet. A class leaves the ballot once it wins. */
export const BALLOT: BallotItem[] = [
  { id: "oracle-manipulation", title: "Price-oracle manipulation", text: "A contract reads its price from a pool's spot balance, so one large trade moves the price it trusts." },
  { id: "signature-replay", title: "Signature replay", text: "A signed permit or order with no nonce or chain id, so the same signature works twice." },
  { id: "share-rounding", title: "Rounding errors in share math", text: "Deposits or withdrawals round the wrong way, so repeated small calls take more than they put in." },
  { id: "vault-inflation", title: "Vault share inflation", text: "The first depositor donates to an empty vault so the next depositor's shares round down to zero." },
  { id: "arbitrary-call", title: "Arbitrary external call", text: "A function calls any address with any data, so it can be pointed at a token to spend users' approvals." },
  { id: "fee-on-transfer", title: "Fee-on-transfer accounting", text: "A contract credits the amount sent instead of the amount received, so balances outgrow the real tokens." },
];

/** Where each won class stands. Updated by hand as the work lands (then redeploy). */
export const BUILD_STATUS: Record<string, { status: "queued" | "building" | "learned"; note?: string }> = {};

// ---------- weeks (pure) ----------

/** The Monday 00:00 UTC that starts the week `unixSeconds` falls in. */
export function weekStart(unixSeconds: number): number {
  return Math.floor((unixSeconds - MONDAY_OFFSET) / WEEK_SECONDS) * WEEK_SECONDS + MONDAY_OFFSET;
}

/** "2027-01-04" for a week start. */
export function weekLabel(week: number): string {
  return new Date(week * 1000).toISOString().slice(0, 10);
}

/** STEER_START as a week start, or null when unset or not a Monday. */
export function parseStart(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const seconds = Date.parse(`${value}T00:00:00Z`) / 1000;
  return Number.isFinite(seconds) && weekStart(seconds) === seconds ? seconds : null;
}

// ---------- the count (pure) ----------

export interface VoteRow {
  wallet: string;
  choice: string;
  updated_at: number;
}

export interface Tally {
  choice: string;
  weight: bigint;
  voters: number;
}

/**
 * Totals per class from each wallet's balance at the close block. A tie goes to the class that reached its
 * total first (its last counted vote is the earliest). Zero total weight: no winner.
 */
export function countVotes(votes: VoteRow[], balances: Map<string, bigint>): { tallies: Tally[]; winner: string | null } {
  const byChoice = new Map<string, Tally & { lastAt: number }>();
  for (const vote of votes) {
    const weight = balances.get(vote.wallet.toLowerCase()) ?? 0n;
    const entry = byChoice.get(vote.choice) ?? { choice: vote.choice, weight: 0n, voters: 0, lastAt: 0 };
    entry.voters += 1;
    if (weight > 0n) {
      entry.weight += weight;
      entry.lastAt = Math.max(entry.lastAt, vote.updated_at);
    }
    byChoice.set(vote.choice, entry);
  }
  const ranked = [...byChoice.values()].sort((a, b) => (a.weight === b.weight ? a.lastAt - b.lastAt : a.weight > b.weight ? -1 : 1));
  const winner = ranked[0] && ranked[0].weight > 0n ? ranked[0].choice : null;
  return { tallies: ranked.map(({ choice, weight, voters }) => ({ choice, weight, voters })), winner };
}

/** The ballot for a week: every class that has not won an earlier week. */
export function ballotFor(pastWinners: string[]): BallotItem[] {
  return BALLOT.filter((item) => !pastWinners.includes(item.id));
}

// ---------- settings ----------

export interface SteerRules {
  token: Address;
  start: number;
}

/** From a settings object (request bindings or the cron's env). */
export function steerRulesFrom(env: Record<string, unknown>): SteerRules | null {
  const token = typeof env.TOKEN_ADDRESS === "string" ? env.TOKEN_ADDRESS.trim() : "";
  const start = parseStart(typeof env.STEER_START === "string" ? env.STEER_START.trim() : "");
  return isAddress(token) && start !== null ? { token: getAddress(token), start } : null;
}

// ---------- storage ----------

export interface ResultRow {
  week: number;
  block: number | null;
  tallies: string;
  winner: string | null;
  counted_at: number;
}

export async function pastResults(db: Db): Promise<ResultRow[]> {
  return (await db.prepare("SELECT * FROM kestrel_vote_results ORDER BY week DESC LIMIT 52").all<ResultRow>()).results;
}

export async function pastWinners(db: Db): Promise<string[]> {
  const rows = (await db.prepare("SELECT winner FROM kestrel_vote_results WHERE winner IS NOT NULL").all<{ winner: string }>()).results;
  return rows.map((row) => row.winner);
}

export async function myVote(db: Db, week: number, wallet: Address): Promise<string | null> {
  return (await db.prepare("SELECT choice FROM kestrel_votes WHERE week = ? AND wallet = ?").bind(week, getAddress(wallet)).first<{ choice: string }>())?.choice ?? null;
}

export async function voterCount(db: Db, week: number): Promise<number> {
  return Number((await db.prepare("SELECT COUNT(*) AS n FROM kestrel_votes WHERE week = ?").bind(week).first<{ n: number }>())?.n ?? 0);
}

export async function castVote(db: Db, week: number, wallet: Address, choice: string, now: number): Promise<void> {
  await db
    .prepare("INSERT INTO kestrel_votes (week, wallet, choice, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (week, wallet) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at")
    .bind(week, getAddress(wallet), choice, now)
    .run();
}

// ---------- the cron step ----------

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const MAX_WEEKS_PER_RUN = 4;

/** The two chain reads the count needs (a fake in tests). */
export interface VoteChain {
  closeBlock(closeTime: number): Promise<bigint>;
  balanceAt(token: Address, wallet: Address, block: bigint): Promise<bigint>;
}

function rpcVoteChain(rpc: string): VoteChain {
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const client = createPublicClient({ chain, transport: http(rpc) });
  return {
    closeBlock: (closeTime) => lastBlockBefore(client, closeTime),
    balanceAt: (token, wallet, block) => client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [wallet], blockNumber: block }),
  };
}

/**
 * Counts every closed week (from STEER_START) that has no result yet, oldest first. Each week is written once.
 * Chain errors throw, so the next run (5 minutes later) tries again.
 */
export async function countClosedWeeks(env: Record<string, unknown>, db: Db, now = Math.floor(Date.now() / 1000), chain?: VoteChain): Promise<string> {
  const rules = steerRulesFrom(env);
  if (!rules) return "off";
  const lastClosed = weekStart(now) - WEEK_SECONDS;
  if (lastClosed < rules.start) return "no closed week yet";
  const done = new Set((await db.prepare("SELECT week FROM kestrel_vote_results WHERE week >= ?").bind(rules.start).all<{ week: number }>()).results.map((row) => row.week));
  const todo: number[] = [];
  for (let week = rules.start; week <= lastClosed && todo.length < MAX_WEEKS_PER_RUN; week += WEEK_SECONDS) if (!done.has(week)) todo.push(week);
  if (todo.length === 0) return "up to date";

  const counted: string[] = [];
  for (const week of todo) {
    const votes = (await db.prepare("SELECT wallet, choice, updated_at FROM kestrel_votes WHERE week = ?").bind(week).all<VoteRow>()).results;
    let block: bigint | null = null;
    const balances = new Map<string, bigint>();
    if (votes.length > 0) {
      if (!chain) {
        const rpc = typeof env.CHAIN_RPC_URL === "string" ? env.CHAIN_RPC_URL : "";
        if (!rpc) throw new Error("CHAIN_RPC_URL is not set");
        chain = rpcVoteChain(rpc);
      }
      block = await chain.closeBlock(week + WEEK_SECONDS);
      for (const vote of votes) balances.set(vote.wallet.toLowerCase(), await chain.balanceAt(rules.token, vote.wallet as Address, block));
    }
    const { tallies, winner } = countVotes(votes, balances);
    const json = JSON.stringify(tallies.map((tally) => ({ choice: tally.choice, weight: tally.weight.toString(), voters: tally.voters })));
    // INSERT OR IGNORE: if two runs overlap, the first result stays.
    await db.prepare("INSERT OR IGNORE INTO kestrel_vote_results (week, block, tallies, winner, counted_at) VALUES (?, ?, ?, ?, ?)").bind(week, block === null ? null : Number(block), json, winner, now).run();
    counted.push(`${weekLabel(week)}: ${winner ?? "no winner"}`);
  }
  return counted.join(", ");
}

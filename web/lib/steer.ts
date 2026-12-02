// Request-side helpers for the Kestrel vote (lib/kestrel-vote.ts holds the rules and the cron count, and is
// kept free of request-only imports because the scheduled handler imports it).
import { type Address, formatUnits } from "viem";
import { tokenFacts } from "./access";
import { ApiError } from "./api";
import type { Db } from "./db";
import { appEnv } from "./env";
import { BALLOT, BUILD_STATUS, WEEK_SECONDS, ballotFor, castVote, myVote, pastResults, pastWinners, steerRulesFrom, voterCount, weekLabel, weekStart } from "./kestrel-vote";

// pons tokens are plain 18-decimal ERC-20s (docs/token); weights are shown in whole tokens.
const TOKEN_DECIMALS = 18;

/** Refusals become JSON errors with this status through lib/api.ts route(). */
export class SteerError extends ApiError {}

const titleOf = (id: string) => BALLOT.find((item) => item.id === id)?.title ?? id;
const wholeTokens = (base: string) => Math.floor(Number(formatUnits(BigInt(base), TOKEN_DECIMALS))).toLocaleString("en-US");

export interface SteerState {
  on: boolean;
  opensOn: string | null;
  week: { start: string; closes: string } | null;
  ballot: { id: string; title: string; text: string }[];
  yourVote: string | null;
  voters: number;
  results: {
    week: string;
    block: number | null;
    winner: { id: string; title: string; status: string; note: string | null } | null;
    tallies: { id: string; title: string; votes: string; voters: number }[];
  }[];
}

/** Everything the page and GET /api/steer show, for this wallet (null = signed out). */
export async function steerState(db: Db, wallet: Address | null, now = Math.floor(Date.now() / 1000)): Promise<SteerState> {
  const rules = steerRulesFrom(appEnv());
  const off: SteerState = { on: false, opensOn: null, week: null, ballot: BALLOT, yourVote: null, voters: 0, results: [] };
  if (!rules) return off;
  const week = weekStart(now);
  if (week < rules.start) return { ...off, on: true, opensOn: weekLabel(rules.start) };
  const [winners, results, voters, yourVote] = await Promise.all([pastWinners(db), pastResults(db), voterCount(db, week), wallet ? myVote(db, week, wallet) : Promise.resolve(null)]);
  return {
    on: true,
    opensOn: null,
    week: { start: weekLabel(week), closes: `${weekLabel(week + WEEK_SECONDS)} 00:00 UTC` },
    ballot: ballotFor(winners),
    yourVote,
    voters,
    results: results.map((row) => ({
      week: weekLabel(row.week),
      block: row.block,
      winner: row.winner ? { id: row.winner, title: titleOf(row.winner), status: BUILD_STATUS[row.winner]?.status ?? "queued", note: BUILD_STATUS[row.winner]?.note ?? null } : null,
      tallies: (JSON.parse(row.tallies) as { choice: string; weight: string; voters: number }[]).map((tally) => ({ id: tally.choice, title: titleOf(tally.choice), votes: wholeTokens(tally.weight), voters: tally.voters })),
    })),
  };
}

/** Records (or changes) this wallet's vote for the current week. */
export async function vote(db: Db, wallet: Address, choice: string, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const rules = steerRulesFrom(appEnv());
  if (!rules) throw new SteerError(409, "the Kestrel vote is not on yet: it starts after the token launches");
  const week = weekStart(now);
  if (week < rules.start) throw new SteerError(409, `the first vote opens on ${weekLabel(rules.start)}`);
  if (!ballotFor(await pastWinners(db)).some((item) => item.id === choice)) throw new SteerError(400, "choice must be one of the ids on this week's ballot");
  const facts = await tokenFacts(rules.token, wallet);
  if (!facts) throw new SteerError(503, "could not read your token balance right now; try again in a minute");
  if (facts.balance === 0n) throw new SteerError(403, `this wallet holds no ${facts.symbol}; only holders can vote (weight = your balance when the vote closes)`);
  await castVote(db, week, wallet, choice, now);
}

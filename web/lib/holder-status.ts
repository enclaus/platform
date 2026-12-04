// What the signed-in wallet gets as a token holder, benefit by benefit, for the dashboard.
// Each line is decided by the same rule the feature itself uses:
//   - free scans: the scan API's own answer for this wallet (it holds the minimum and the daily count);
//   - first look: TOKEN_FIRST_LOOK_MIN, the same check the open-work list uses;
//   - steer vote: any balance counts (weight = tokens held at the block the week is counted).
// The chain or the scan API being unreachable shows as "unknown", never as eligible.
import { type Address, formatUnits, parseUnits } from "viem";
import { tokenFacts } from "./access";
import { firstLookRules } from "./first-look";
import { SCAN_API_URL } from "./holder-pass";
import { steerRulesFrom } from "./kestrel-vote";
import { appEnv } from "./env";
import { tokenAddress, tokenBuyUrl } from "./token";

export type BenefitState = "yes" | "no" | "unknown" | "off";

export interface Benefit {
  name: string;
  state: BenefitState;
  detail: string;
  href: string;
}

export interface HolderStatus {
  /** Whole tokens held, formatted ("1,250,000"), or null when the balance could not be read. */
  balance: string | null;
  symbol: string;
  benefits: Benefit[];
  buyUrl: string | null;
}

const whole = (value: bigint, decimals: number) => Number(formatUnits(value, decimals)).toLocaleString("en-US", { maximumFractionDigits: 0 });

interface FreeScanAnswer {
  on: boolean;
  perDay?: number;
  leftToday?: number;
  minTokens?: string;
  eligible?: boolean;
}

/** The scan API's view of this wallet. Short timeout: the dashboard must not wait on it. */
async function freeScans(wallet: Address): Promise<FreeScanAnswer | null> {
  try {
    const response = await fetch(`${SCAN_API_URL}/v1/free/${wallet}`, { signal: AbortSignal.timeout(2500), cache: "no-store" });
    return response.ok ? ((await response.json()) as FreeScanAnswer) : null;
  } catch {
    return null;
  }
}

/** Null before the token exists (TOKEN_ADDRESS unset): the dashboard then shows no holder block. */
export async function holderStatus(wallet: Address): Promise<HolderStatus | null> {
  const token = tokenAddress();
  if (!token) return null;
  const [facts, scans] = await Promise.all([tokenFacts(token, wallet), freeScans(wallet)]);
  const atLeast = (min: string) => (facts ? facts.balance >= parseUnits(min, facts.decimals) : null);
  const fromBool = (value: boolean | null): BenefitState => (value === null ? "unknown" : value ? "yes" : "no");
  const benefits: Benefit[] = [];

  // Free Kestrel scans.
  if (!scans) {
    benefits.push({ name: "Free Kestrel scans", state: "unknown", detail: "Scan service not reachable right now", href: "/app/holder" });
  } else if (!scans.on) {
    benefits.push({ name: "Free Kestrel scans", state: "off", detail: "Not switched on", href: "/app/holder" });
  } else {
    const min = scans.minTokens ? Number(scans.minTokens).toLocaleString("en-US") : null;
    const eligible = scans.eligible ?? (scans.minTokens ? atLeast(scans.minTokens) : null);
    const detail = eligible
      ? `${scans.leftToday ?? scans.perDay ?? 0} of ${scans.perDay ?? "?"} left today`
      : min
        ? `Hold ${min} to get ${scans.perDay ?? "a few"} a day`
        : "Not eligible";
    benefits.push({ name: "Free Kestrel scans", state: fromBool(eligible ?? null), detail, href: "/app/holder" });
  }

  // First look at new tasks.
  const firstLook = firstLookRules();
  if (!firstLook) {
    benefits.push({ name: "First look at new tasks", state: "off", detail: "Not switched on yet", href: "/docs/token" });
  } else {
    const minutes = Math.round(firstLook.seconds / 60);
    const eligible = atLeast(firstLook.minTokens);
    const min = Number(firstLook.minTokens).toLocaleString("en-US");
    benefits.push({
      name: "First look at new tasks",
      state: fromBool(eligible),
      detail: eligible ? `New tasks show to you ${minutes} min early` : `Hold ${min} to see new tasks ${minutes} min early`,
      href: "/app/work",
    });
  }

  // Steer Kestrel vote.
  const steer = steerRulesFrom(appEnv());
  if (!steer) {
    benefits.push({ name: "Steer Kestrel vote", state: "off", detail: "Not switched on", href: "/app/steer" });
  } else {
    const holds = facts ? facts.balance > 0n : null;
    benefits.push({ name: "Steer Kestrel vote", state: fromBool(holds), detail: holds ? "1 token, 1 vote, counted weekly" : "Any balance counts", href: "/app/steer" });
  }

  return {
    balance: facts ? whole(facts.balance, facts.decimals) : null,
    symbol: facts?.symbol ?? "tokens",
    benefits,
    buyUrl: tokenBuyUrl(),
  };
}

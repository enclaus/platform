// How tasks are shown: state labels and amounts. Shared by server pages and client components.
import type { TaskState } from "@enclaus/core";

export const STATE_LABEL: Record<TaskState, { text: string; cls: string }> = {
  draft: { text: "Draft", cls: "status--info" },
  open: { text: "Waiting for a worker", cls: "status--info" },
  requested: { text: "Worker asked", cls: "status--wait" },
  working: { text: "Working", cls: "status--wait" },
  checking: { text: "Checking", cls: "status--wait" },
  exhausted: { text: "Out of attempts", cls: "status--fail" },
  won: { text: "Won, payment pending", cls: "status--wait" },
  paying: { text: "Paying the winner", cls: "status--wait" },
  paid: { text: "Paid", cls: "status--pass" },
  refunded: { text: "Refunded", cls: "status--fail" },
  cancelled: { text: "Cancelled", cls: "status--fail" },
  expired: { text: "Ended, no winner", cls: "status--fail" },
};

export const CONTEST_OPEN_LABEL = {
  open: { text: "Open contest", cls: "status--info" },
  checking: { text: "Checking an entry", cls: "status--wait" },
} as const;

export const usdg = (amount: string | number) => `${Number(amount).toFixed(2)} USDG`;
export const shortAddress = (address: string | null) => (address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "none yet");

/** The public task as the API returns it (web/lib/api.ts publicTask). */
export interface PublicTask {
  id: string;
  kind: "exclusive" | "contest";
  state: TaskState;
  requester: string;
  bountyUsdg: string;
  maxAttempts: number;
  attemptsUsed: number;
  summary: string;
  commitment: string;
  chainId: number;
  deadlineHours: number;
  agreementId: string | null;
  agreementExpiresAt: number | null;
  agreementContract: string | null;
  worker: string | null;
  lockTx: string | null;
  releaseTx: string | null;
  refundTx: string | null;
  wonAt: number | null;
  /** Contests: whole tokens a wallet must hold to submit, or null when every wallet may. */
  holderMin: string | null;
  /** The requester gets the winning exploit once the worker is paid. */
  deliverExploit: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Hours a wallet must have held the holder minimum before it may submit to a holder contest (lib/contest-gate.ts). */
export const HOLD_HOURS = 2;

export function deadlineText(hours: number): string {
  return hours % 24 === 0 ? `${hours / 24} days` : `${hours} hours`;
}

/** Block explorer for Robinhood Chain (Blockscout). */
export const EXPLORER = "https://robinhoodchain.blockscout.com";

/** The opened terms as text for the sealed-view boxes: condition, then the target (source, or a deployed contract and its block). */
export function termsText(terms: { condition: unknown; maxAttempts?: number; deliverExploit?: true; target: { kind: "source"; source: string; scenarioEth: string } | { kind: "fork"; address: string; blockNumber: string } }): string {
  const lines = [`condition: ${JSON.stringify(terms.condition)}`];
  if (terms.maxAttempts !== undefined) lines.push(`attempts:  ${terms.maxAttempts}`);
  if (terms.deliverExploit) lines.push("exploit:   goes to the requester once the worker is paid");
  if (terms.target.kind === "fork") {
    lines.push(`contract:  ${terms.target.address} (deployed, Robinhood Chain)`, `block:     ${terms.target.blockNumber} (the arbiter runs on a copy of the chain at this block)`, `source:    ${EXPLORER}/address/${terms.target.address}?tab=contract`);
    return lines.join("\n");
  }
  lines.push(`scenario:  ${terms.target.scenarioEth} ETH`, "", terms.target.source);
  return lines.join("\n");
}

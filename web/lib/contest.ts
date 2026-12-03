// Open contests (docs/plan-open-contest.md): any signed-in wallet may submit, the terms are public,
// and the bounty stays in the requester wallet until a win. Only the starter wallet may post one in
// v1, because the payout runs from the cron with that wallet's key.

import { type Address, createPublicClient, erc20Abi, formatUnits, http } from "viem";
import { type TaskTerms, commitmentOfTerms, validateTerms } from "@enclaus/core";
import { USDG, USDG_DECIMALS } from "@enclaus/escrow";
import { ApiError } from "./api";
import { appEnv } from "./env";

export { KESTREL } from "./starter-approver";

/**
 * Checks the clear-text terms posted with a contest and returns them as stored JSON. They must be
 * valid, marked contest, and match the task's commitment and bounty, so the public copy is exactly
 * what the arbiter judges. Pure, for tests.
 */
export function contestTermsJson(raw: unknown, task: { id: string; commitment: string; bountyUsdg: string }): string {
  if (!raw || typeof raw !== "object") throw new ApiError(400, "a contest needs its terms in the clear (publicTerms)");
  const terms = raw as TaskTerms;
  try {
    validateTerms(terms, task.id);
  } catch (error) {
    throw new ApiError(400, `invalid contest terms: ${(error as Error).message}`);
  }
  if (terms.contest !== true) throw new ApiError(400, "contest terms must say contest: true");
  if (commitmentOfTerms(terms) !== task.commitment) throw new ApiError(400, "the contest terms do not match the commitment");
  if (Number(terms.bountyUsdg) !== Number(task.bountyUsdg)) throw new ApiError(400, "the contest terms name a different bounty");
  const json = JSON.stringify(terms);
  if (json.length > 300_000) throw new ApiError(400, "contest terms are too large");
  return json;
}

/** The requester wallet's USDG balance, shown as "bounty held" on an open contest. Null when unreadable. */
export async function contestBountyHeld(requester: string): Promise<{ balance: string | null }> {
  const rpc = appEnv().CHAIN_RPC_URL;
  if (typeof rpc !== "string" || !rpc) return { balance: null };
  try {
    const client = createPublicClient({ transport: http(rpc, { timeout: 5_000 }) });
    const units = await client.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [requester as Address] });
    return { balance: formatUnits(units, USDG_DECIMALS) };
  } catch {
    return { balance: null };
  }
}

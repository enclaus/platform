// The retest rules both the server and the page use (docs/plan-retest.md). Pure, so the browser can import it.
import { MAX_RETEST_NUMBER } from "@enclaus/core";

/** Retests included with a paid task, and how long they, and the exploit copy, are available after payment. */
export const RETESTS_INCLUDED = 3;
export const RETEST_DAYS = 30;

/** What the requester's page and API get for each finished retest. */
export interface RetestView {
  number: number;
  result: "still-works" | "stopped" | "not-comparable" | "not-tested";
  createdAt: number;
}

export const RETEST_TEXT: Record<RetestView["result"], { title: string; body: string; cls: string }> = {
  "stopped": { title: "Exploit stopped", body: "The exploit works on the original code and no longer works on this fix.", cls: "status--pass" },
  "still-works": { title: "Exploit still works", body: "The same exploit works on this fix too.", cls: "status--fail" },
  "not-comparable": { title: "Not comparable", body: "The exploit did not work, but the code changed in a way that could explain it. This does not show that the bug is gone.", cls: "status--wait" },
  "not-tested": { title: "Not tested", body: "The run did not give an answer. This one does not count.", cls: "status--info" },
};

/** Paid tasks are final, so `updatedAt` is when the task was paid. */
export const retestWindowEnds = (paidAt: number) => paidAt + RETEST_DAYS * 86_400;

/** Retests left. One that gave no answer ("not-tested", for example a fix that does not compile) is not counted. */
export function retestsLeft(done: readonly Pick<RetestView, "result" | "number">[]): number {
  if (done.some((retest) => retest.number >= MAX_RETEST_NUMBER)) return 0;
  return Math.max(0, RETESTS_INCLUDED - done.filter((retest) => retest.result !== "not-tested").length);
}

/** The number the next fix is sealed to. */
export const nextRetestNumber = (done: readonly Pick<RetestView, "number">[]) => Math.max(0, ...done.map((retest) => retest.number)) + 1;

/** Handing over exploits came with arbiter 0.7.0; an older one refuses nothing but cannot deliver. */
export function arbiterDelivers(version: string | undefined | null): boolean {
  const [major, minor] = (version ?? "").split(".").map(Number);
  return major > 0 || (major === 0 && minor >= 7);
}

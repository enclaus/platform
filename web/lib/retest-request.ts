// Shared by the deliver and retest routes: the task, for its requester only, and the call to the arbiter.
import type { Address } from "viem";
import { ApiError, isWallet } from "./api";
import { type Db, type TaskRow, getTask } from "./db";
import { arbiterRequest } from "./enclave";
import { appEnv } from "./env";
import type { AskArbiter } from "./retests";

/** A retest compiles two sources and runs the exploit up to four times, so it gets longer than a check. */
const RETEST_TIMEOUT_MS = 240_000;

export async function retestTask(db: Db, id: string, wallet: Address): Promise<TaskRow> {
  const task = await getTask(db, id);
  if (!task) throw new ApiError(404, "no such task");
  if (!isWallet(task.requester, wallet)) throw new ApiError(403, "only the requester can do this");
  return task;
}

export const askRetestArbiter: AskArbiter = (path, body) =>
  arbiterRequest(appEnv(), path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, RETEST_TIMEOUT_MS);

// Gathers the two best-effort inputs the metrics document needs (the Robinhood Chain head and the
// scan API's usage) and builds it. Shared by GET /api/metrics and the /metrics page so both show the
// same numbers. Either input being unreachable never fails the call.
import type { Db } from "./db";
import { serverEnv } from "./env";
import { type Metrics, buildMetrics } from "./metrics";
import { fetchScanUsage } from "./scan-usage";

/** Robinhood Chain head via a raw eth_blockNumber call; null when the RPC is unset or unreachable. */
export async function chainHead(): Promise<number | null> {
  let rpc: string;
  try {
    rpc = serverEnv("CHAIN_RPC_URL");
  } catch {
    return null;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const response = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    const data = (await response.json().catch(() => ({}))) as { result?: string };
    return data.result ? Number.parseInt(data.result, 16) : null;
  } catch {
    return null;
  }
}

export async function collectMetrics(db: Db): Promise<Metrics> {
  const [block, scanUsage] = await Promise.all([chainHead(), fetchScanUsage()]);
  return buildMetrics(db, { block, scanUsage });
}

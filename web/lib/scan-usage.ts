// Fetches the scan API's public daily usage counts (GET /v1/usage) for the metrics endpoint. Numbers
// only: the scan API records no address, IP, wallet, source or exploit. Best-effort — returns null on
// any failure, so the metrics endpoint still answers with the on-chain and task figures.
import type { ScanUsage } from "./metrics";

/** Kestrel's public scan API. Fixed public URL; no secret and no per-request configuration needed. */
export const SCAN_API_URL = "https://kestrel.enclaus.dev";

export async function fetchScanUsage(days = 30): Promise<ScanUsage | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`${SCAN_API_URL}/v1/usage?days=${days}`, { signal: controller.signal, headers: { accept: "application/json" } }).finally(() => clearTimeout(timer));
    if (!response.ok) return null;
    const data = (await response.json()) as { on?: boolean; totals?: Record<string, number>; days?: { day: string; counts: Record<string, number> }[] };
    if (!data.on || !data.totals || !Array.isArray(data.days)) return null;
    return { totals: data.totals, days: data.days };
  } catch {
    return null;
  }
}

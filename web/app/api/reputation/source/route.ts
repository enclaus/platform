// GET /api/reputation/source   public facts the reputation writer needs: every paid task, its worker,
// bounty and release transaction, and the worker's ERC-8004 agent id when known. Nothing sealed.
import { NextResponse } from "next/server";
import { route } from "@/lib/api";
import { database } from "@/lib/env";
import { WORKER_AGENT_IDS } from "@/lib/agent-registration";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const rows = (
    await database().prepare("SELECT id, worker, bounty_usdg, release_tx, updated_at FROM tasks WHERE state = 'paid' AND release_tx IS NOT NULL ORDER BY updated_at").all<{ id: string; worker: string; bounty_usdg: string; release_tx: string; updated_at: number }>()
  ).results;
  return NextResponse.json({
    paid: rows.map((row) => ({ taskId: row.id, worker: row.worker, bountyUsdg: row.bounty_usdg, releaseTx: row.release_tx, paidAt: row.updated_at, agentId: WORKER_AGENT_IDS[row.worker.toLowerCase()] ?? null })),
  }, { headers: { "cache-control": "no-store" } });
});

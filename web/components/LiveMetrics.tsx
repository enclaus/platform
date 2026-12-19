"use client";

// A small live-numbers block for the verify page: fetches the public /api/metrics in the browser on
// load, so the figures are always current and never baked into the static page. If the fetch fails
// (or JavaScript is off, leaving the static fallback), it points at the live Metrics page instead.
import { useEffect, useState } from "react";

interface Totals {
  tasksPosted: number;
  exploitsProven: number;
  paidTasks: number;
  usdgPaid: string;
  refundedTasks: number;
  usdgRefunded: string;
  requesters: number;
  workers: number;
}

export function LiveMetrics() {
  const [totals, setTotals] = useState<Totals | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/metrics", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { totals?: Totals }) => {
        if (!live) return;
        if (data.totals) setTotals(data.totals);
        else setFailed(true);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  if (failed) {
    return (
      <p className="docs-live-metrics-fallback">
        Live numbers: <a href="/metrics">Metrics</a> (<a href="/api/metrics">JSON</a>).
      </p>
    );
  }

  const dash = "…";
  const tiles: { label: string; value: string }[] = [
    { label: "Tasks posted", value: totals ? String(totals.tasksPosted) : dash },
    { label: "Exploits proven", value: totals ? String(totals.exploitsProven) : dash },
    { label: "USDG paid", value: totals ? totals.usdgPaid : dash },
    { label: "USDG refunded", value: totals ? `${totals.usdgRefunded} (${totals.refundedTasks})` : dash },
    { label: "Requester wallets", value: totals ? String(totals.requesters) : dash },
    { label: "Worker wallets", value: totals ? String(totals.workers) : dash },
  ];

  return (
    <aside className="docs-live-metrics" aria-label="Live numbers">
      <div className="docs-live-metrics-head">
        <span>Live numbers</span>
        <a href="/metrics">Metrics &rsaquo;</a>
      </div>
      <div className="docs-live-metrics-grid">
        {tiles.map((t) => (
          <div className="docs-live-metric" key={t.label}>
            <b>{t.value}</b>
            <span>{t.label}</span>
          </div>
        ))}
      </div>
      <p className="docs-live-metrics-foot">
        Read live from <a href="/api/metrics">/api/metrics</a>. Requester and worker counts include our own wallets, so they are an upper bound on outside use.
      </p>
    </aside>
  );
}

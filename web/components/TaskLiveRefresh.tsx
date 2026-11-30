"use client";
// Keeps a task page current without a manual reload: while the task can still change, it asks the
// API every few seconds (only while the tab is visible) and redraws the page when the state, the
// attempts or the update time moved. Stops by itself once the task is final.
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

const FINAL = new Set(["paid", "refunded", "cancelled"]);
const INTERVAL_MS = 5000;

export function TaskLiveRefresh({ id, state, updatedAt }: { id: string; state: string; updatedAt: number }) {
  const router = useRouter();
  const seen = useRef(`${state}:${updatedAt}`);

  useEffect(() => {
    seen.current = `${state}:${updatedAt}`;
    if (FINAL.has(state)) return;
    let stopped = false;
    const check = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const response = await fetch(`/api/tasks/${id}`, { cache: "no-store" }).catch(() => null);
      if (!response?.ok) return;
      const { task } = (await response.json()) as { task: { state: string; updatedAt: number } };
      const now = `${task.state}:${task.updatedAt}`;
      if (now !== seen.current) {
        seen.current = now;
        router.refresh();
      }
    };
    const timer = setInterval(check, INTERVAL_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [id, state, updatedAt, router]);

  return null;
}

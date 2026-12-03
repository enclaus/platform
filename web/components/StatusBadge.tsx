import type { TaskState } from "@enclaus/core";
import { CONTEST_OPEN_LABEL, STATE_LABEL } from "@/lib/task-view";

/** Open contests read "Open contest" while open, and "Checking an entry" while one is judged. */
export function StatusBadge({ state, kind = "exclusive" }: { state: TaskState; kind?: "exclusive" | "contest" }) {
  const label = kind === "contest" && (state === "open" || state === "checking") ? CONTEST_OPEN_LABEL[state] : STATE_LABEL[state];
  return <span className={`status ${label.cls}`}>{label.text}</span>;
}

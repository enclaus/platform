import type { TaskState } from "@enclaus/core";
import { STATE_LABEL } from "@/lib/task-view";

export function StatusBadge({ state }: { state: TaskState }) {
  const label = STATE_LABEL[state];
  return <span className={`status ${label.cls}`}>{label.text}</span>;
}

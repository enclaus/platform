// Re-exports for the end-to-end scripts, plus a task id helper (same format the browser uses).
export { commitmentOfTerms, generateKeyPair, openText, randomSalt, seal, termsCommitment } from "../../packages/core/src/index.ts";
export type { TaskTerms } from "../../packages/core/src/index.ts";

export function newTaskIdForTests(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

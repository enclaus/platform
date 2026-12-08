// Kestrel's AI step: a model writes candidate exploits, the runner judges each one exactly as it
// judges a fixed-pattern candidate (compile, two fresh chains, condition read). Only a candidate the
// runner confirms is reported. Runs after the fixed search, never instead of it.
// Plan and limits: docs/plan-kestrel-ai-step.md.

import { type Condition } from "@enclaus/core";
import { type AnyVerdict, checkTaskAny } from "@enclaus/runner";
import type { TargetFunction } from "../surface.ts";
import { checkExploit, checkScenario, setAsideScenario, withScenario } from "./checks.ts";
import { type AttemptNote, buildMessages, parseAnswer } from "./prompt.ts";
import { type AiBudget, type AiUsage, type CandidateWriter, ZERO_USAGE, addUsage, estimateTokens } from "./writer.ts";

export interface AiLimits {
  /** Model calls per scan. */
  maxCalls: number;
  /** Candidates sent to the runner per scan. */
  maxCandidates: number;
  /** Estimated input tokens per call (oldest attempts are dropped to fit). */
  maxInputTokens: number;
  /** Output tokens per call, reasoning included. */
  maxOutputTokens: number;
  /** Wall time of the whole AI step. */
  timeBudgetMs: number;
  /** Sources longer than this skip the AI step. */
  maxSourceChars: number;
}

export const DEFAULT_AI_LIMITS: AiLimits = {
  maxCalls: 6,
  maxCandidates: 5,
  maxInputTokens: 24_000,
  maxOutputTokens: 4_000,
  timeBudgetMs: 150_000,
  maxSourceChars: 60_000,
};

export interface AiStepOptions {
  writer: CandidateWriter;
  /** Shared spending cap; without one the step is free only if the writer is (replay). */
  budget?: AiBudget;
  limits?: Partial<AiLimits>;
}

export interface AiStepInput extends AiStepOptions {
  /** The source as scanned, Scenario included. */
  preparedSource: string;
  /** True when that Scenario could not be deployed: the model must write one. */
  setupFailed: boolean;
  scenarioEth: string;
  conditions: Condition[];
  /** Conditions that were guessed, not asked for. */
  guessed?: Condition[];
  surface: TargetFunction[];
  /** Same as the fixed search's: whether "paid and got it" is ordinary for a condition. */
  paymentCouldExplain: (condition: Condition) => boolean;
  onTry?: (index: number, label: string, outcome: AnyVerdict["outcome"] | "rejected" | "setup-reverted") => void;
  /** Test seam: the runner's check. */
  check?: typeof checkTaskAny;
}

export interface AiReport {
  model: string;
  calls: number;
  candidates: number;
  usage: AiUsage;
  durationMs: number;
  /** Why the step did not run, or stopped early. */
  reason?: string;
  /** True when a setup deployed and a candidate actually ran (always, unless the model had to write the setup). */
  setupRan: boolean;
  /** What happened to each answer that did not hit, in order (outcome and a short message). */
  attempts: { outcome: string; message: string }[];
}

export interface AiStepResult extends AiReport {
  found: boolean;
  exploitSource?: string;
  /** Set when the hit needed a model-written Scenario: report it as "found with an AI-written setup". */
  scenarioSource?: string;
  /** The full source the hit ran against (the target unchanged, plus the Scenario). */
  targetSource?: string;
  condition?: Condition;
}

const same = (a: Condition, b: Condition) => JSON.stringify(a) === JSON.stringify(b);

export async function runAiStep(input: AiStepInput): Promise<AiStepResult> {
  const started = Date.now();
  const limits = { ...DEFAULT_AI_LIMITS, ...input.limits };
  const check = input.check ?? checkTaskAny;
  let usage: AiUsage = ZERO_USAGE;
  let calls = 0;
  let candidates = 0;
  let setupRan = !input.setupFailed;
  const history: AttemptNote[] = [];
  const end =(reason?: string, hit?: Partial<AiStepResult>): AiStepResult => ({
    found: Boolean(hit?.found),
    ...hit,
    model: input.writer.model,
    calls,
    candidates,
    setupRan,
    attempts: history.map((note) => ({ outcome: note.outcome, message: note.message.slice(0, 300) })),
    usage,
    durationMs: Date.now() - started,
    ...(reason ? { reason } : {}),
  });

  // A guessed condition a plain payment could explain (holding a token after a deposit) does not count
  // for model-written candidates: the fixed search can re-run its own candidate without paying, a
  // model's candidate cannot be rewritten that way, so such hits would be unproven.
  const counted = input.conditions.filter((c) => !(input.paymentCouldExplain(c) && input.guessed?.some((g) => same(g, c))));
  if (counted.length === 0) return end("AI step skipped: the only conditions left are ones a payment could explain");
  if (input.preparedSource.length > limits.maxSourceChars) return end(`AI step skipped: the source is over ${limits.maxSourceChars} characters`);

  const base = setAsideScenario(input.preparedSource);
  const shown = input.setupFailed ? base : input.preparedSource;

  while (calls < limits.maxCalls && candidates < limits.maxCandidates) {
    if (Date.now() - started > limits.timeBudgetMs) return end("AI step time budget used up");
    const messages = buildMessages({
      source: shown,
      surface: input.surface,
      conditions: counted,
      needScenario: input.setupFailed,
      scenarioEth: input.scenarioEth,
      history,
      maxInputTokens: limits.maxInputTokens,
    });
    if (!messages) return end(`AI step skipped: the prompt does not fit ${limits.maxInputTokens} tokens`);
    const worst = input.writer.worstCaseUsd(estimateTokens(messages), limits.maxOutputTokens);
    if (input.budget ? !input.budget.canSpend(worst) : worst > 0) return end("AI budget used up");

    let answer;
    try {
      answer = await input.writer.write({ messages, maxOutputTokens: limits.maxOutputTokens });
    } catch (error) {
      return end(`model call failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    }
    calls++;
    usage = addUsage(usage, answer.usage);
    input.budget?.add(answer.usage.costUsd);
    if (answer.refused) return end("the model declined to write an exploit");

    const parsed = parseAnswer(answer.text);
    if (!parsed.exploit) {
      history.push({ outcome: "no candidate", message: parsed.why ?? "no code" });
      continue;
    }
    const exploitCheck = checkExploit(parsed.exploit);
    if (!exploitCheck.ok) {
      history.push({ exploit: parsed.exploit, outcome: "rejected before running", message: exploitCheck.why });
      input.onTry?.(candidates + 1, `ai:${input.writer.model} call ${calls}`, "rejected");
      continue;
    }
    let targetSource = input.preparedSource;
    if (input.setupFailed) {
      const scenarioCheck = parsed.scenario ? checkScenario(parsed.scenario) : { ok: false as const, why: "the automatic setup failed, so a Scenario block is required" };
      if (!scenarioCheck.ok) {
        history.push({ exploit: parsed.exploit, scenario: parsed.scenario, outcome: "rejected before running", message: scenarioCheck.why });
        input.onTry?.(candidates + 1, `ai:${input.writer.model} call ${calls}`, "rejected");
        continue;
      }
      targetSource = withScenario(base, parsed.scenario!);
    }

    candidates++;
    const label = `ai:${input.writer.model} candidate ${candidates}`;
    let verdict: AnyVerdict;
    try {
      verdict = await check({ target: { kind: "source", source: targetSource, scenarioEth: input.scenarioEth }, conditions: counted, exploitSource: parsed.exploit });
    } catch (error) {
      // The runner throws when a deployment reverts: the Scenario's, or the Exploit's own constructor.
      const message = (error instanceof Error ? (error as Error & { shortMessage?: string }).shortMessage ?? error.message : String(error)).slice(0, 300);
      input.onTry?.(candidates, label, "setup-reverted");
      history.push({ exploit: parsed.exploit, scenario: parsed.scenario, outcome: "setup failed", message: `deploying the Scenario or the Exploit failed: ${message}` });
      if (!input.setupFailed) return end(`the setup failed while checking an AI candidate: ${message}`);
      continue;
    }
    input.onTry?.(candidates, label, verdict.outcome);
    if (verdict.outcome !== "invalid-task" && verdict.outcome !== "invalid-exploit") setupRan = true;
    if (verdict.outcome === "condition-true") {
      return end(undefined, {
        found: true,
        exploitSource: parsed.exploit,
        targetSource,
        condition: verdict.condition ?? undefined,
        ...(input.setupFailed ? { scenarioSource: parsed.scenario } : {}),
      });
    }
    history.push({ exploit: parsed.exploit, scenario: input.setupFailed ? parsed.scenario : undefined, outcome: verdict.outcome, message: verdict.message });
    // With the automatic setup, a broken task stays broken whatever the model writes.
    if (verdict.outcome === "invalid-task" && !input.setupFailed) return end(verdict.message);
  }
  return end(calls >= limits.maxCalls ? "no AI candidate made a condition true (call limit reached)" : "no AI candidate made a condition true");
}

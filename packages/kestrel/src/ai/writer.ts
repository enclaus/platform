// The model behind Kestrel's AI step, as a narrow interface. Phase 0 ships only a replay writer
// (stored answers, $0) for tests and the bench; real model clients come with the measurement in
// docs/plan-kestrel-ai-step.md, phase 1, and need the owner's yes before any paid call.

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  /** What the call cost, in USD, as the provider reports or as computed from its prices. */
  costUsd: number;
}

export interface WriteRequest {
  messages: ChatTurn[];
  maxOutputTokens: number;
}

export interface WriteAnswer {
  text: string;
  usage: AiUsage;
  /** The model declined (a safety refusal). The step stops: asking again costs money for the same answer. */
  refused?: boolean;
}

export interface CandidateWriter {
  /** Shown in results, e.g. "locksley-27b (OffRouter, E2EE v3)". */
  readonly model: string;
  /** Worst-case USD for one call of this size; checked against the budget before the call is made. */
  worstCaseUsd(inputTokens: number, maxOutputTokens: number): number;
  write(request: WriteRequest): Promise<WriteAnswer>;
}

export const ZERO_USAGE: AiUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

export const addUsage = (a: AiUsage, b: AiUsage): AiUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  costUsd: a.costUsd + b.costUsd,
});

/** USD for a call at per-million-token prices. */
export const costUsd = (inputTokens: number, outputTokens: number, inputPerMtok: number, outputPerMtok: number) =>
  (inputTokens * inputPerMtok + outputTokens * outputPerMtok) / 1_000_000;

/**
 * A spending cap shared by every scan that uses it (the daily cap in a service, the run cap in the
 * bench). A call is made only if its worst case still fits; what it really cost is then added.
 */
export class AiBudget {
  spentUsd = 0;
  readonly capUsd: number;
  constructor(capUsd: number) {
    if (!(capUsd >= 0)) throw new RangeError("budget cap must be zero or more");
    this.capUsd = capUsd;
  }
  canSpend(usd: number): boolean {
    return this.spentUsd + usd <= this.capUsd;
  }
  add(usd: number): void {
    this.spentUsd += usd;
  }
}

/** Plays back stored answers in order, free. When they run out it answers with nothing. */
export class ReplayWriter implements CandidateWriter {
  readonly model: string;
  readonly requests: WriteRequest[] = [];
  private readonly answers: string[];
  private next = 0;
  constructor(answers: string[], model = "replay") {
    this.answers = answers;
    this.model = model;
  }
  worstCaseUsd(): number {
    return 0;
  }
  async write(request: WriteRequest): Promise<WriteAnswer> {
    this.requests.push(request);
    const text = this.answers[this.next++] ?? "";
    return { text, usage: { inputTokens: estimateTokens(request.messages), outputTokens: Math.ceil(text.length / 4), costUsd: 0 } };
  }
}

/** Rough token count (4 characters a token): used only to keep prompts under the limit before a call. */
export const estimateTokens = (messages: ChatTurn[]) => Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4);

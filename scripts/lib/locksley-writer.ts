// Kestrel's AI step talking to OffRouter's Locksley model over E2EE v3, from Node. Used by the phase 1
// measurement only (docs/plan-kestrel-ai-step.md); the scan API does not use it.
//
// Every call is encrypted to the attested Locksley enclave with OffRouter's own pinned client files
// (web/public/vendor/offrouter, hashes in web/lib/offrouter-pins.json). The attestation is verified
// before the first call and again when the enclave reports a stale key. The prompt and the answer never
// leave this process in plain text. The API key is read by the caller from a local file and only ever
// goes into the Authorization header; error texts are scrubbed of it.
//
// Paid: each call costs money. Callers must pass an AiBudget with a hard cap (runAiStep checks the
// worst case before every call).

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CandidateWriter, WriteAnswer, WriteRequest } from "../../packages/kestrel/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const API = "https://offrouter.org/v1";
export const LOCKSLEY = "locksley-27b";
const CALL_TIMEOUT_MS = 180_000;
// Our token estimate is characters / 4; Solidity can tokenize denser. Budget checks assume 1.5x.
const INPUT_ESTIMATE_MARGIN = 1.5;

interface Session {
  body: Record<string, unknown>;
  headers: Record<string, string>;
  applied(headers: Headers): boolean;
  decryptCompletion(completion: unknown): Promise<{ choices?: { message?: { content?: string }; finish_reason?: string }[] }>;
}
interface HybridKey {
  key_id: string;
  algo: string;
  public_key: string;
  model: string;
}

async function loadPinned(file: "e2ee.js" | "verify.js"): Promise<any> {
  const pins = JSON.parse(readFileSync(path.join(ROOT, "web/lib/offrouter-pins.json"), "utf8"));
  const bytes = readFileSync(path.join(ROOT, "web/public/vendor/offrouter", file));
  if (createHash("sha256").update(bytes).digest("hex") !== pins[file]) throw new Error(`${file} does not match the pinned hash`);
  return import(`data:text/javascript;base64,${bytes.toString("base64")}`);
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`OffRouter answered ${response.status} for ${new URL(url).pathname}`);
  return response.json();
}

export class LocksleyWriter implements CandidateWriter {
  readonly model = `${LOCKSLEY} (OffRouter, E2EE v3)`;
  /** Every call's usage as OffRouter reported it, for the measurement report. */
  readonly log: { inputTokens: number; outputTokens: number; costUsd: number; finish: string; usageReported: boolean }[] = [];
  private readonly apiKey: string;
  private readonly inputPerMtok: number;
  private readonly outputPerMtok: number;
  private readonly e2eeName: string;
  private readonly lib: any;
  private readonly verifier: any;
  private key: HybridKey | null = null;
  signer = "";

  private constructor(apiKey: string, catalogEntry: any, lib: any, verifier: any) {
    this.apiKey = apiKey;
    this.inputPerMtok = Number(catalogEntry.input_usdc_per_mtok);
    this.outputPerMtok = Number(catalogEntry.output_usdc_per_mtok);
    this.e2eeName = catalogEntry.e2ee.model;
    this.lib = lib;
    this.verifier = verifier;
  }

  /** Loads the pinned client, reads Locksley's live price and checks it is still E2EE v3. */
  static async create(apiKey: string): Promise<LocksleyWriter> {
    if (!/^off_sk_\S+$/.test(apiKey)) throw new Error("the key file does not hold an off_sk_ key");
    const [lib, verifier, catalog] = await Promise.all([loadPinned("e2ee.js"), loadPinned("verify.js"), getJson(`${API}/models`)]);
    const entry = (catalog.data ?? catalog).find((m: { id: string }) => m.id === LOCKSLEY);
    if (entry?.e2ee?.version !== "3") throw new Error(`${LOCKSLEY} is not listed as E2EE v3 right now`);
    if (!(Number(entry.input_usdc_per_mtok) > 0 && Number(entry.output_usdc_per_mtok) > 0)) throw new Error("no price listed for Locksley");
    const writer = new LocksleyWriter(apiKey, entry, lib, verifier);
    await writer.attest();
    return writer;
  }

  get prices() {
    return { inputPerMtok: this.inputPerMtok, outputPerMtok: this.outputPerMtok };
  }

  private async attest(): Promise<void> {
    const nonce = randomBytes(32).toString("hex");
    const report = await getJson(`${API}/private/attestation?model=${LOCKSLEY}&nonce=${nonce}`);
    const checked = await this.verifier.attestedHybridKey(report, nonce);
    if (!checked.ok) throw new Error(`Locksley attestation did not verify: ${checked.why}`);
    const keyBytes = Buffer.from(checked.key.public_key, "hex");
    if (checked.key.model !== this.e2eeName || keyBytes.length !== 1216 || createHash("sha256").update(keyBytes).digest("hex") !== checked.key.key_id.toLowerCase()) {
      throw new Error("the attested key does not match the model or its key_id");
    }
    this.key = checked.key;
    this.signer = checked.signer;
  }

  worstCaseUsd(inputTokens: number, maxOutputTokens: number): number {
    return (inputTokens * INPUT_ESTIMATE_MARGIN * this.inputPerMtok + maxOutputTokens * this.outputPerMtok) / 1_000_000;
  }

  private scrub(text: string): string {
    return text.split(this.apiKey).join("[key removed]").slice(0, 300);
  }

  async write(request: WriteRequest): Promise<WriteAnswer> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const key = this.key!;
      const session: Session = await this.lib.encryptRequest(
        { model: LOCKSLEY, messages: request.messages, max_tokens: request.maxOutputTokens, stream: false },
        { key: { algo: key.algo, public_key: key.public_key, key_id: key.key_id }, model: key.model },
      );
      const response = await fetch(`${API}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${this.apiKey}`, ...session.headers },
        body: JSON.stringify(session.body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const text = await response.text();
      if (response.status === 409 && /e2ee_stale_key/.test(text) && attempt === 0) {
        await this.attest(); // the enclave was redeployed: verify the new one, then retry once
        continue;
      }
      if (!response.ok) throw new Error(`OffRouter answered ${response.status}: ${this.scrub(text)}`);
      if (!session.applied(response.headers)) throw new Error("OffRouter did not encrypt the answer; it was discarded");
      const completion = JSON.parse(text);
      const opened = await session.decryptCompletion(completion);
      const choice = opened.choices?.[0];
      const content = choice?.message?.content ?? "";
      const finish = String(choice?.finish_reason ?? completion?.choices?.[0]?.finish_reason ?? "");
      // Token counts are metadata the gateway sees anyway; if they are missing, charge the worst case.
      const reported = completion?.usage;
      const usageReported = Number.isFinite(reported?.prompt_tokens) && Number.isFinite(reported?.completion_tokens);
      const inputTokens = usageReported ? Number(reported.prompt_tokens) : Math.ceil(JSON.stringify(request.messages).length / 4 * INPUT_ESTIMATE_MARGIN);
      const outputTokens = usageReported ? Number(reported.completion_tokens) : request.maxOutputTokens;
      const listed = (inputTokens * this.inputPerMtok + outputTokens * this.outputPerMtok) / 1_000_000;
      const charged = Number(reported?.cost ?? reported?.cost_usd ?? NaN);
      const costUsd = Number.isFinite(charged) ? Math.max(charged, listed) : listed;
      this.log.push({ inputTokens, outputTokens, costUsd, finish, usageReported });
      return { text: content, usage: { inputTokens, outputTokens, costUsd }, refused: finish === "content_filter" || undefined };
    }
    throw new Error("the enclave key went stale twice in a row");
  }
}

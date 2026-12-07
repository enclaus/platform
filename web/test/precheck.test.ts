import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import pins from "../lib/offrouter-pins.json";
import {
  CHAT_MODEL_IDS,
  V3_HEADER_NAMES,
  offrouterChat,
  parseModelEntry,
  buildRequestBody,
  buildRequestHeaders,
  describeHttpError,
  loadPinned,
  matchesPin,
  redactKey,
  shortKeyId,
  sseData,
} from "../lib/offrouter-e2ee";
import {
  CONTEXT_WARN_CHARS,
  KEY_STORAGE_NAME,
  buildMessages,
  contextWarning,
  contextWarningFor,
  encryptionLabel,
  encryptionNote,
  historyCharacters,
  estimateMaxCostUsd,
  forgetKey,
  formatPrice,
  keyLooksValid,
  loadKey,
  saveKey,
} from "../lib/precheck-rules";

const KEY = "off_sk_abcdef1234567890";
const fakeStorage = () => {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
};

describe("request builder", () => {
  const messages = buildMessages("contract A {}", "What breaks?");
  it("never adds tools or logprobs and always streams", () => {
    const body = buildRequestBody("locksley-27b", messages, 100);
    expect(body).toEqual({ model: "locksley-27b", messages, max_tokens: 100, stream: true });
    expect(Object.keys(body)).not.toContain("tools");
    expect(Object.keys(body)).not.toContain("logprobs");
  });
  it("puts the key in the Authorization header only", () => {
    const headers = buildRequestHeaders(KEY, { "X-E2EE-Version": "3" });
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(buildRequestBody("locksley-27b", messages, 100))).not.toContain(KEY);
    expect(Object.entries(headers).filter(([name]) => name !== "authorization").some(([, v]) => v.includes(KEY))).toBe(false);
  });
  it("names the five v3 headers", () => {
    expect([...V3_HEADER_NAMES]).toEqual(["X-E2EE-Version", "X-Model-Pub-Key", "X-E2EE-Encap", "X-E2EE-Nonce", "X-E2EE-Timestamp"]);
  });
  it("asks the model about the pasted source", () => {
    expect(messages[1].content).toContain("What breaks?");
    expect(messages[1].content).toContain("contract A {}");
  });
});

describe("hash pinning", () => {
  const bytes = new TextEncoder().encode("hello");
  const hello = createHash("sha256").update(bytes).digest("hex");
  it("accepts the exact bytes and rejects anything else", async () => {
    expect(await matchesPin(bytes, hello)).toBe(true);
    expect(await matchesPin(bytes, hello.toUpperCase())).toBe(true);
    expect(await matchesPin(new TextEncoder().encode("hellO"), hello)).toBe(false);
  });
  it("has 64-hex pins for both files", () => {
    expect(pins["e2ee.js"]).toMatch(/^00ea0baaef618727[0-9a-f]{48}$/);
    expect(pins["verify.js"]).toMatch(/^5eb9a164779aa514[0-9a-f]{48}$/);
  });
  it("refuses a file that is missing, is an HTML 404 page, or has another hash", async () => {
    const reply = (body: string, init?: ResponseInit) => (async () => new Response(body, init)) as unknown as typeof fetch;
    await expect(loadPinned("e2ee.js", reply("<html>", { status: 200, headers: { "content-type": "text/html" } }))).rejects.toThrow(/not installed/);
    await expect(loadPinned("e2ee.js", reply("nope", { status: 404 }))).rejects.toThrow(/not installed/);
    await expect(loadPinned("e2ee.js", reply("export const x = 1;", { headers: { "content-type": "text/javascript" } }))).rejects.toThrow(/pinned hash/);
    await expect(loadPinned("verify.js", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).rejects.toThrow(/could not be loaded/);
  });
});

describe("key handling", () => {
  it("accepts only off_sk_ keys", () => {
    expect(keyLooksValid(` ${KEY} `)).toBe(true);
    expect(keyLooksValid("sk-123456789")).toBe(false);
    expect(keyLooksValid("off_sk_")).toBe(false);
  });
  it("keeps the key in session storage unless the user opts in", () => {
    const stores = { session: fakeStorage(), local: fakeStorage() };
    saveKey(stores, KEY, false);
    expect(stores.session.data.get(KEY_STORAGE_NAME)).toBe(KEY);
    expect(stores.local.data.size).toBe(0);
    expect(loadKey(stores)).toEqual({ key: KEY, remembered: false });
  });
  it("moves it to local storage on opt-in and never leaves a second copy", () => {
    const stores = { session: fakeStorage(), local: fakeStorage() };
    saveKey(stores, KEY, false);
    saveKey(stores, KEY, true);
    expect(stores.session.data.size).toBe(0);
    expect(loadKey(stores)).toEqual({ key: KEY, remembered: true });
    forgetKey(stores);
    expect(loadKey(stores)).toBeNull();
    expect(stores.local.data.size).toBe(0);
  });
  it("survives blocked storage", () => {
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    const stores = { session: broken, local: broken };
    expect(() => saveKey(stores, KEY, false)).not.toThrow();
    expect(loadKey(stores)).toBeNull();
    expect(() => forgetKey(stores)).not.toThrow();
  });
  it("removes the key from error text", () => {
    expect(redactKey(`bad ${KEY} here`, KEY)).toBe("bad [key removed] here");
    expect(describeHttpError(400, JSON.stringify({ error: { message: `echo ${KEY}` } }), KEY)).not.toContain(KEY);
  });
});

describe("error messages", () => {
  it("maps the common statuses", () => {
    expect(describeHttpError(401, "", KEY)).toMatch(/did not accept this key/);
    expect(describeHttpError(402, "", KEY)).toMatch(/no balance/);
    expect(describeHttpError(500, "not json", KEY)).toBe("OffRouter answered 500.");
  });
});

describe("price and context", () => {
  it("rounds float prices from the API", () => {
    expect(formatPrice(1.7999999999999998)).toBe("$1.80");
    expect(formatPrice(0.36)).toBe("$0.36");
  });
  it("warns above about 90,000 characters, not below", () => {
    expect(contextWarning(CONTEXT_WARN_CHARS)).toBeNull();
    expect(contextWarning(CONTEXT_WARN_CHARS + 1)).toMatch(/32,768 tokens/);
  });
  it("estimates a call at the doc's example size", () => {
    // 10,000 tokens in and 1,000 out is about $0.0054 at 0.36 / 1.80.
    expect(estimateMaxCostUsd(30_000, 1000, 0.36, 1.8)).toBeCloseTo(0.0054, 4);
  });
  it("shortens a key_id for display", () => {
    expect(shortKeyId("a".repeat(64))).toBe("aaaaaaaa…aaaa");
  });
});

describe("stream parsing", () => {
  it("yields data payloads across chunk boundaries and ignores event names", async () => {
    const parts = ["event: x\ndata: {\"a\":1}\n\nda", "ta: [DONE]\n\n"];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    const out: string[] = [];
    for await (const data of sseData(body)) out.push(data);
    expect(out).toEqual(['{"a":1}', "[DONE]"]);
  });
});

const entry = (id: string, version: string, extra: object = {}) => ({
  id, type: "chat", runs_in: "Phala GPU TEE", context_length: 131072, input_usdc_per_mtok: 0.18, output_usdc_per_mtok: 0.72,
  e2ee: { version, model: `vendor/${id}` }, ...extra,
});

describe("chat catalog", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reads version, price and in-enclave name; ignores non-chat and non-E2EE entries", () => {
    expect(parseModelEntry(entry("gpt-oss-120b", "2"))).toMatchObject({ id: "gpt-oss-120b", version: 2, e2eeName: "vendor/gpt-oss-120b", contextTokens: 131072 });
    expect(parseModelEntry(entry("locksley-27b", "3"))?.version).toBe(3);
    expect(parseModelEntry(entry("flux", "2", { type: "image" }))).toBeNull();
    expect(parseModelEntry({ id: "x", type: "chat" })).toBeNull();
    expect(parseModelEntry(entry("odd", "4"))).toBeNull();
  });
  it("offers only the curated models that OffRouter still lists with E2EE, in our order", async () => {
    const data = [entry("glm-5.3-flash", "2"), entry("locksley-27b", "3"), entry("gpt-oss-120b", "2"), entry("not-ours", "2"), entry("deepseek-v4.1-flash", "2", { e2ee: undefined })];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data })));
    const models = await offrouterChat.loadCatalog();
    expect(models.map((m) => m.id)).toEqual(["locksley-27b", "gpt-oss-120b", "glm-5.3-flash"]);
    expect(CHAT_MODEL_IDS.length).toBeLessThanOrEqual(4);
  });
  it("never calls a v2 model post-quantum or v3", () => {
    expect(encryptionLabel(3)).toBe("E2EE v3, post-quantum (X-Wing)");
    expect(encryptionLabel(2)).not.toMatch(/v3|X-Wing/);
    expect(encryptionLabel(2)).toMatch(/not post-quantum/);
    expect(encryptionNote(2)).toMatch(/not checked by this page/);
  });
  it("warns near each model's own context and counts the whole conversation", () => {
    expect(contextWarningFor(10_000, 32_768)).toBeNull();
    expect(contextWarningFor(100_000, 32_768)).toMatch(/32,768 tokens/);
    expect(contextWarningFor(100_000, 131_072)).toBeNull();
    expect(historyCharacters([{ role: "user", content: "abc" }, { role: "assistant", content: "de" }])).toBe(5);
  });
});

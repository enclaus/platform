// The agent loop against a fake Enclaus API (in-memory, no network, no chain).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type KeyPair, type SealedBox, generateKeyPair, openText, seal } from "@enclaus/core";
import { KestrelAgent, type PublicTask } from "../src/agent.ts";
import type { SearchInput, SearchResult } from "../src/search.ts";

const OTHER = "0x00000000000000000000000000000000000000aa";

function task(id: string, state: string, extra: Partial<PublicTask> = {}): PublicTask {
  return { id, state, requester: OTHER, worker: null, bountyUsdg: "5", attemptsUsed: 0, maxAttempts: 3, summary: `task ${id}`, ...extra };
}

async function setup(options: { open?: PublicTask[]; work?: PublicTask[]; found?: boolean; expireSessionOnce?: boolean } = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const arbiter = await generateKeyPair();
  const calls: { method: string; route: string; body?: any }[] = [];
  const submitted: string[] = [];
  const searched: SearchInput[] = [];
  let signIns = 0;
  let expire = options.expireSessionOnce ?? false;
  let agentKey: KeyPair | null = null;
  const termsFor = new Map<string, SealedBox>();

  const json = (body: unknown, status = 200, cookie?: string) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(cookie ? { "set-cookie": `${cookie}; Path=/; HttpOnly` } : {}) } });

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = url.pathname + url.search;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, route, body });
    if (route === "/api/auth/nonce") return json({ nonce: "abcdef1234567890" }, 200, "enclaus_nonce=n");
    if (route === "/api/auth/verify") {
      signIns++;
      return json({ address: account.address }, 200, `enclaus_session=s${signIns}`);
    }
    if (expire && route.startsWith("/api/tasks")) {
      expire = false;
      return json({ error: "sign in" }, 401);
    }
    if (route === "/api/tasks?view=work") return json({ tasks: options.work ?? [] });
    if (route === "/api/tasks?view=open") return json({ tasks: options.open ?? [] });
    if (route === "/api/arbiter") return json({ sealingPublicKey: arbiter.publicKey, mode: "SIMULATED" });
    const match = route.match(/^\/api\/tasks\/([0-9a-z]+)(\/\w+)?$/);
    if (match && !match[2]) return json({ boxes: { terms: termsFor.has(match[1]) ? [termsFor.get(match[1])] : [] } });
    if (match?.[2] === "/request") return json({ task: task(match[1], "requested") });
    if (match?.[2] === "/submit") {
      submitted.push(await openText(body.exploit, arbiter.privateKey, `exploit:${match[1]}:1`));
      return json({ verdict: { outcome: "condition-true" }, task: task(match[1], "paid") });
    }
    if (match?.[2] === "/settle") return json({ task: task(match[1], "paid") });
    return json({ error: "not found" }, 404);
  }) as typeof fetch;

  const search = async (input: SearchInput): Promise<SearchResult> => {
    searched.push(input);
    return options.found === false
      ? { found: false, tried: 40, durationMs: 1, surface: [], reason: "no candidate made the condition true" }
      : { found: true, tried: 1, durationMs: 1, surface: [], exploitSource: "contract Exploit { function run(address) external {} }", profile: "stub" };
  };

  const agent = new KestrelAgent({ baseUrl: "http://enclaus.test", account, stateFile: path.join(mkdtempSync(path.join(tmpdir(), "kestrel-")), "state.json"), fetchImpl, search, maxOpenRequests: 2 });
  agentKey = await agent.sealingKey();
  const sealTermsFor = async (id: string) => {
    const terms = { v: 1, taskId: id, target: { kind: "source", source: "contract Scenario {}", scenarioEth: "1" }, condition: { template: "role-taken", getter: "owner()" }, bountyUsdg: "5", maxAttempts: 3, requesterKey: "00".repeat(32), salt: `0x${"11".repeat(32)}` };
    termsFor.set(id, await seal(JSON.stringify(terms), agentKey!.publicKey, `task-terms:${id}`));
  };
  return { agent, account, calls, submitted, searched, sealTermsFor, signIns: () => signIns };
}

describe("KestrelAgent", () => {
  it("requests open tasks up to its limit, skips its own, and never asks twice", async () => {
    const open = [task("a1", "open"), task("a2", "open"), task("a3", "open")];
    const t = await setup({ open });
    const own = task("a0", "open", { requester: t.account.address });
    open.unshift(own);
    const first = await t.agent.tick();
    expect(first.filter((line) => line.includes("requested"))).toHaveLength(2);
    expect(t.calls.filter((c) => c.route.endsWith("/request")).every((c) => typeof c.body.workerKey === "string")).toBe(true);
    await t.agent.tick();
    expect(t.calls.filter((c) => c.route.endsWith("/request")).map((c) => c.route)).toEqual(["/api/tasks/a1/request", "/api/tasks/a2/request", "/api/tasks/a3/request"]);
    expect(t.calls.some((c) => c.route.includes(own.id))).toBe(false);
  });

  it("opens the sealed terms, searches, and submits the exploit sealed to the arbiter, once", async () => {
    const t = await setup({ work: [task("b1", "working", { worker: "me" })] });
    await t.sealTermsFor("b1");
    const lines = await t.agent.tick();
    expect(t.searched[0].condition).toEqual({ template: "role-taken", getter: "owner()" });
    expect(t.submitted).toEqual(["contract Exploit { function run(address) external {} }"]);
    expect(lines.at(-1)).toContain("condition-true");
    await t.agent.tick();
    expect(t.submitted).toHaveLength(1);
  });

  it("gives up without submitting when the search finds nothing (no attempt used)", async () => {
    const t = await setup({ work: [task("c1", "working")], found: false });
    await t.sealTermsFor("c1");
    const lines = await t.agent.tick();
    expect(t.submitted).toHaveLength(0);
    expect(lines[lines.length - 1]).toContain("gave up");
    expect(t.agent.state.gaveUp.c1).toContain("no exploit found");
    await t.agent.tick();
    expect(t.searched).toHaveLength(1);
  });

  it("signs in again once when the session has expired", async () => {
    const t = await setup({ expireSessionOnce: true });
    await t.agent.tick();
    expect(t.signIns()).toBe(2);
  });
});

// End-to-end task API checks against a running app (local Workers preview) and a running arbiter.
// Two throwaway wallets (requester, worker) are generated here. Covers everything before the chain:
// create (sealed in "the browser" here), list, request, decline, prepare lock (Bull API builds,
// server verifies), plus abuse cases. Confirm-lock and submit need a chain and run in the fork test.
//   node scripts/tasks-e2e.ts http://localhost:4881

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decodeFunctionData } from "viem";
import { commitmentOfTerms, generateKeyPair, newTaskIdForTests, openText, randomSalt, seal, type TaskTerms } from "./lib/e2e-helpers.ts";
import { AGREEMENT_ABI, USDG } from "../packages/escrow/src/index.ts";
import { signInMessage } from "../web/lib/auth.ts";

const base = process.argv[2] ?? "http://localhost:4881";
const host = new URL(base).host;
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

async function signIn() {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const nonceResponse = await fetch(`${base}/api/auth/nonce`);
  const nonceCookie = nonceResponse.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_nonce="))!;
  const { nonce } = await nonceResponse.json();
  const message = signInMessage({ address: wallet.address, domain: host, uri: `${base}/app`, nonce, issuedAt: new Date() });
  const response = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature: await wallet.signMessage({ message }) }) });
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("enclaus_session="))!;
  return { wallet, cookie };
}
const api = (path: string, cookie: string | null, body?: unknown) =>
  fetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

const requester = await signIn();
const worker = await signIn();
const requesterKeys = await generateKeyPair();
const workerKeys = await generateKeyPair();

// The arbiter's public keys, as the browser would fetch them.
const arbiter = await (await api("/api/arbiter", null)).json();
check(arbiter.mode === "SIMULATED" && /^[0-9a-f]{64}$/.test(arbiter.sealingPublicKey), `arbiter keys published (mode ${arbiter.mode})`);

// Seal the terms in "the browser" and create the task.
const id = newTaskIdForTests();
const terms: TaskTerms = {
  v: 1,
  taskId: id,
  target: { kind: "source", source: "contract Scenario { function target() external view returns (address) { return address(this); } }", scenarioEth: "0" },
  condition: { template: "role-taken", getter: "owner()" },
  bountyUsdg: "10",
  maxAttempts: 2,
  requesterKey: requesterKeys.publicKey,
  salt: randomSalt(),
};
const commitment = commitmentOfTerms(terms);
const sealed = {
  arbiter: await seal(JSON.stringify(terms), arbiter.sealingPublicKey, `task-terms:${id}`),
  requester: await seal(JSON.stringify(terms), requesterKeys.publicKey, `task-terms:${id}`),
};
const createBody = { id, commitment, bountyUsdg: "10", maxAttempts: 2, deadlineHours: 72, summary: "Exploit check: one access-controlled contract", terms: sealed, requesterKey: requesterKeys.publicKey };

check((await api("/api/tasks", null, createBody)).status === 401, "create without signing in: 401");
check((await api("/api/tasks", requester.cookie, { ...createBody, bountyUsdg: "60" })).status === 422, "bounty above the 50 USDG cap: 422");
check((await api("/api/tasks", requester.cookie, { ...createBody, terms: { ...sealed, arbiter: sealed.requester } })).status === 400, "terms not sealed to the arbiter: 400");
const created = await api("/api/tasks", requester.cookie, createBody);
const createdBody = await created.json();
check(created.status === 201 && createdBody.task.state === "open", `task created and published (state ${createdBody.task?.state})`);
check((await api("/api/tasks", requester.cookie, createBody)).status >= 400, "same task id twice: refused");

// Public view: listed as open work, no sealed content anywhere.
const open = await (await api("/api/tasks?view=open", null)).json();
const listed = open.tasks.find((t: { id: string }) => t.id === id);
check(Boolean(listed) && !JSON.stringify(open).includes("owner()") && !JSON.stringify(open).includes("contract Scenario"), "open list shows the task, without any sealed content");
const viewerDetail = await (await api(`/api/tasks/${id}`, worker.cookie)).json();
check(viewerDetail.role === "viewer" && Object.keys(viewerDetail.boxes).length === 0, "a stranger sees no sealed boxes");
const requesterDetail = await (await api(`/api/tasks/${id}`, requester.cookie)).json();
check(requesterDetail.role === "requester" && (await openText(requesterDetail.boxes.terms.find((b: { to: string }) => b.to === requesterKeys.publicKey), requesterKeys.privateKey, `task-terms:${id}`)).includes("owner()"), "the requester can open their own sealed terms");

// Request, decline, request again.
check((await api(`/api/tasks/${id}/request`, requester.cookie, { workerKey: workerKeys.publicKey })).status === 403, "requester requesting their own task: 403");
const requested = await (await api(`/api/tasks/${id}/request`, worker.cookie, { workerKey: workerKeys.publicKey })).json();
check(requested.task?.state === "requested" && requested.task.worker === worker.wallet.address, "worker request recorded");
check((await api(`/api/tasks/${id}/decline`, worker.cookie, {})).status === 403, "worker declining someone else's task: 403");
const declined = await (await api(`/api/tasks/${id}/decline`, requester.cookie, {})).json();
check(declined.task?.state === "open" && declined.task.worker === null, "requester declines: back to open, worker cleared");
await api(`/api/tasks/${id}/request`, worker.cookie, { workerKey: workerKeys.publicKey });

// Prepare the lock: Bull builds it, our server verifies it. Payee must be the worker.
const prepared = await api(`/api/tasks/${id}/lock/prepare`, requester.cookie, {});
const preparedBody = await prepared.json();
if (prepared.ok) {
  const create = decodeFunctionData({ abi: AGREEMENT_ABI, data: preparedBody.steps[1].data });
  const [params] = create.args as unknown as [{ payee: string; asset: string; amount: bigint }];
  check(params.payee === worker.wallet.address && params.asset === USDG && params.amount === 10_000_000n, "lock prepared: payee = the worker, 10 USDG, verified");
} else {
  check(false, `lock prepare failed: ${preparedBody.error}`);
}
check((await api(`/api/tasks/${id}/lock/prepare`, worker.cookie, {})).status === 403, "worker preparing the requester's lock: 403");
check((await api(`/api/tasks/${id}/cancel`, requester.cookie, {})).status === 200, "requester can still cancel before any money is locked");
check((await api(`/api/tasks/${id}/request`, worker.cookie, { workerKey: workerKeys.publicKey })).status === 409, "a cancelled task accepts nothing: 409");

console.log(failures === 0 ? "all task API checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);

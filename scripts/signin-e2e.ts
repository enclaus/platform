// End-to-end wallet sign-in against a running app (local Workers preview), with a throwaway test
// key generated here. No real wallet, no network beyond localhost.
//   node scripts/signin-e2e.ts http://localhost:4881

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signInMessage } from "../web/lib/auth.ts";

const base = process.argv[2] ?? "http://localhost:4881";
const host = new URL(base).host;
const wallet = privateKeyToAccount(generatePrivateKey());
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};
const cookieFrom = (response: Response, name: string) =>
  response.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`)) ?? "";

async function signIn(domain = host) {
  const nonceResponse = await fetch(`${base}/api/auth/nonce`);
  const nonceCookie = cookieFrom(nonceResponse, "enclaus_nonce");
  const { nonce } = await nonceResponse.json();
  const message = signInMessage({ address: wallet.address, domain, uri: `${base}/app`, nonce, issuedAt: new Date() });
  const signature = await wallet.signMessage({ message });
  const response = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature }) });
  return { response, nonceCookie, message, signature };
}

// 1. Logged out: the app shows the sign-in button.
const loggedOut = await (await fetch(`${base}/app`)).text();
check(loggedOut.includes("Sign in with wallet"), "logged out: /app shows 'Sign in with wallet'");

// 2. Genuine sign-in sets an HttpOnly session cookie and the app shows the address on first paint.
const { response, nonceCookie, message, signature } = await signIn();
const session = cookieFrom(response, "enclaus_session");
const raw = response.headers.getSetCookie().find((c) => c.startsWith("enclaus_session=")) ?? "";
check(response.status === 200 && session.length > 20, "sign-in accepted, session cookie set");
check(/HttpOnly/i.test(raw) && /SameSite=Lax/i.test(raw), "session cookie is HttpOnly and SameSite=Lax");
const me = await (await fetch(`${base}/api/auth/session`, { headers: { cookie: session } })).json();
check(me.address === wallet.address, "session endpoint returns the signed-in address");
const page = await (await fetch(`${base}/app`, { headers: { cookie: session } })).text();
check(page.includes(`${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}`) && !page.includes("Sign in with wallet"), "signed in: /app shows the address on first paint");

// 3. Attacks.
const replay = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature }) });
check(replay.status === 400, "replay without the nonce cookie: refused");
const replayWithOldCookie = await fetch(`${base}/api/auth/verify`, { method: "POST", headers: { "content-type": "application/json", cookie: nonceCookie }, body: JSON.stringify({ message, signature }) });
// Must be refused once used nonces are recorded in D1 (next step). Until then this is a known gap.
check(replayWithOldCookie.status !== 200, `replay with the old nonce cookie: refused (status ${replayWithOldCookie.status})`);
const otherSite = await signIn("evil.example");
check(otherSite.response.status === 401, "message signed for another site: refused");
const forged = await fetch(`${base}/api/auth/session`, { headers: { cookie: `enclaus_session=${session.split("=")[1].slice(0, -4)}AAAA` } });
check((await forged.json()).address === null, "tampered session cookie: not signed in");

// 4. Sign out.
const out = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie: session } });
check(/enclaus_session=;/.test(out.headers.getSetCookie().join(";")), "sign out clears the session cookie");

console.log(failures === 0 ? "all sign-in checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);

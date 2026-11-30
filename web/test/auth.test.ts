import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AuthError, newNonce, readToken, signInMessage, signToken, verifySignIn } from "../lib/auth.ts";

const SECRET = "test-secret-that-is-long-enough-1234567890";
const now = () => Math.floor(Date.now() / 1000);

describe("signed tokens", () => {
  it("round-trips a session and rejects tampering, the wrong kind, the wrong secret and expiry", async () => {
    const token = await signToken("session", { addr: "0xabc", exp: now() + 60 }, SECRET);
    expect((await readToken("session", token, SECRET, now()))?.addr).toBe("0xabc");

    const [payload, sig] = token.split(".");
    const forged = `${btoa(JSON.stringify({ k: "session", addr: "0xevil", exp: now() + 60 })).replace(/=+$/, "")}.${sig}`;
    expect(await readToken("session", forged, SECRET, now())).toBeNull();
    expect(await readToken("session", `${payload}.${sig.slice(0, -2)}xx`, SECRET, now())).toBeNull();
    expect(await readToken("nonce", token, SECRET, now())).toBeNull();
    expect(await readToken("session", token, `${SECRET}-other`, now())).toBeNull();
    expect(await readToken("session", token, SECRET, now() + 61)).toBeNull();
    expect(await readToken("session", undefined, SECRET, now())).toBeNull();
    expect(await readToken("session", "garbage", SECRET, now())).toBeNull();
  });

  it("refuses a short secret", async () => {
    await expect(signToken("session", { exp: 1 }, "short")).rejects.toThrow(AuthError);
  });
});

describe("verifySignIn", () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const domain = "enclaus.dev";
  const make = (overrides: Partial<Parameters<typeof signInMessage>[0]> = {}) =>
    signInMessage({ address: wallet.address, domain, uri: `https://${domain}/app`, nonce: "abc123def456", issuedAt: new Date(), ...overrides });

  it("accepts a genuine signed message and returns the address", async () => {
    const message = make();
    const signature = await wallet.signMessage({ message });
    expect(await verifySignIn({ message, signature, expectedNonce: "abc123def456", domain, now: new Date() })).toBe(wallet.address);
  });

  it("rejects another site's domain, a replayed nonce, an expired message, and a signature by someone else", async () => {
    const message = make();
    const signature = await wallet.signMessage({ message });
    await expect(verifySignIn({ message, signature, expectedNonce: "abc123def456", domain: "evil.example", now: new Date() })).rejects.toThrow(AuthError);
    await expect(verifySignIn({ message, signature, expectedNonce: "another-nonce", domain, now: new Date() })).rejects.toThrow(AuthError);
    await expect(verifySignIn({ message, signature, expectedNonce: "abc123def456", domain, now: new Date(Date.now() + 11 * 60_000) })).rejects.toThrow(AuthError);
    const other = privateKeyToAccount(generatePrivateKey());
    await expect(verifySignIn({ message, signature: await other.signMessage({ message }), expectedNonce: "abc123def456", domain, now: new Date() })).rejects.toThrow(/signature/);
  });

  it("rejects text that is not a sign-in message", async () => {
    await expect(verifySignIn({ message: "hello", signature: "0x00", expectedNonce: "x", domain, now: new Date() })).rejects.toThrow(AuthError);
  });

  it("makes unpredictable alphanumeric nonces", () => {
    const a = newNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newNonce()).not.toBe(a);
  });
});

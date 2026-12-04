import { readFileSync } from "node:fs";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { describe, expect, it } from "vitest";
import {
  SealError,
  boxHashV2,
  generateKeyPair,
  generateXWingKeyPair,
  openAnyText,
  openV2,
  recipientIdOf,
  sealTo,
  sealingKeyVersion,
  seal,
  sealForV2,
  sealV2,
  sealingKeyFromSignature,
  sealingKeyV2FromSignature,
  xwingKeyId,
  xwingKeyPairFromSeed,
} from "../src/index.ts";

const CONTEXT = "task-terms:0148";
const kat = JSON.parse(readFileSync(new URL("./xwing-kat.json", import.meta.url), "utf8")) as Record<string, string>;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytes = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const flip = (text: string, at = 0) => text.slice(0, at) + (text[at] === "0" ? "1" : "0") + text.slice(at + 1);

describe("X-Wing known answers (draft-connolly-cfrg-xwing-kem-10)", () => {
  it("derives the published public key from the seed", async () => {
    const pair = await xwingKeyPairFromSeed(bytes(kat.seed));
    expect(pair.publicKey).toBe(kat.pk);
    expect(hex(pair.secretKey)).toBe(kat.sk);
  });

  it("encapsulates to the published ciphertext and shared secret", () => {
    const { cipherText, sharedSecret } = xwing.encapsulate(bytes(kat.pk), bytes(kat.eseed));
    expect(hex(cipherText)).toBe(kat.ct);
    expect(hex(sharedSecret)).toBe(kat.ss);
    expect(hex(xwing.decapsulate(bytes(kat.ct), bytes(kat.sk)))).toBe(kat.ss);
  });
});

describe("sealed boxes v2", () => {
  it("round-trips and names the recipient by key id", async () => {
    const arbiter = await generateXWingKeyPair();
    const box = await sealV2("exploit source", arbiter.publicKey, CONTEXT);
    expect(box.v).toBe(2);
    expect(box.to).toBe(await xwingKeyId(arbiter.publicKey));
    expect(box.kem).toHaveLength(1120 * 2);
    expect(await openAnyText(box, { v2: arbiter }, CONTEXT)).toBe("exploit source");
  });

  it("refuses the wrong key, the wrong context and any changed byte", async () => {
    const arbiter = await generateXWingKeyPair();
    const other = await generateXWingKeyPair();
    const box = await sealV2("terms", arbiter.publicKey, CONTEXT);
    await expect(openV2(box, other, CONTEXT)).rejects.toThrow(SealError);
    // Same key id but another secret: the KEM gives a different secret and AES-GCM refuses.
    await expect(openV2(box, { ...arbiter, secretKey: other.secretKey }, CONTEXT)).rejects.toThrow(SealError);
    await expect(openV2(box, arbiter, "task-terms:0149")).rejects.toThrow(SealError);
    await expect(openV2({ ...box, ct: flip(box.ct) }, arbiter, CONTEXT)).rejects.toThrow(SealError);
    await expect(openV2({ ...box, kem: flip(box.kem, 10) }, arbiter, CONTEXT)).rejects.toThrow(SealError);
    await expect(openV2({ ...box, nonce: flip(box.nonce) }, arbiter, CONTEXT)).rejects.toThrow(SealError);
  });

  it("seals one plaintext to several recipients", async () => {
    const arbiter = await generateXWingKeyPair();
    const requester = await generateXWingKeyPair();
    const bundle = await sealForV2("bundle", { arbiter: arbiter.publicKey, requester: requester.publicKey }, CONTEXT);
    expect(await openAnyText(bundle.requester, { v2: requester }, CONTEXT)).toBe("bundle");
    expect(await openAnyText(bundle.arbiter, { v2: arbiter }, CONTEXT)).toBe("bundle");
  });

  it("hashes a box to a stable 32-byte id that changes with any field", async () => {
    const pair = await generateXWingKeyPair();
    const box = await sealV2("x", pair.publicKey, CONTEXT);
    expect(await boxHashV2(box)).toMatch(/^[0-9a-f]{64}$/);
    expect(await boxHashV2(box)).toBe(await boxHashV2({ ...box }));
    expect(await boxHashV2({ ...box, ct: flip(box.ct) })).not.toBe(await boxHashV2(box));
  });

  it("opens v1 and v2 boxes with the matching key and refuses a missing one", async () => {
    const v1 = await generateKeyPair();
    const v2 = await generateXWingKeyPair();
    const old = await seal("old", v1.publicKey, CONTEXT);
    const fresh = await sealV2("new", v2.publicKey, CONTEXT);
    expect(await openAnyText(old, { v1, v2 }, CONTEXT)).toBe("old");
    expect(await openAnyText(fresh, { v1, v2 }, CONTEXT)).toBe("new");
    await expect(openAnyText(fresh, { v1 }, CONTEXT)).rejects.toThrow(SealError);
    await expect(openAnyText(old, { v2 }, CONTEXT)).rejects.toThrow(SealError);
  });
});

describe("either format by key", () => {
  it("seals to the format the key is for and names the recipient the same way", async () => {
    const v1 = await generateKeyPair();
    const v2 = await generateXWingKeyPair();
    expect(sealingKeyVersion(v1.publicKey)).toBe(1);
    expect(sealingKeyVersion(v2.publicKey)).toBe(2);
    expect(sealingKeyVersion("ab")).toBeNull();
    const a = await sealTo("a", v1.publicKey, CONTEXT);
    const b = await sealTo("b", v2.publicKey, CONTEXT);
    expect(a.v).toBe(1);
    expect(b.v).toBe(2);
    expect(a.to).toBe(await recipientIdOf(v1.publicKey));
    expect(b.to).toBe(await recipientIdOf(v2.publicKey));
    await expect(sealTo("c", "ab", CONTEXT)).rejects.toThrow(SealError);
  });
});

describe("v2 key from a wallet signature", () => {
  const signature = `0x${"ab".repeat(65)}` as const;

  it("is the same every time and unrelated to the v1 key", async () => {
    const a = await sealingKeyV2FromSignature(signature);
    const b = await sealingKeyV2FromSignature(signature);
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.publicKey).toHaveLength(1216 * 2);
    const v1 = await sealingKeyFromSignature(signature);
    expect(a.publicKey.slice(-64)).not.toBe(v1.publicKey);
  });
});

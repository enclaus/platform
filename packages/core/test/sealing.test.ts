import { describe, expect, it } from "vitest";
import {
  SealError,
  type SealedBox,
  boxHash,
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  keyPairFromSeed,
  open,
  openText,
  seal,
  sealFor,
} from "../src/index.ts";

const terms = JSON.stringify({ target: "0x4f1c8e02b7a9d35c61e0f2a4b8c9d7e6f1a0a92e", condition: "funds-leave", bountyUsdg: "50" });
const CONTEXT = "task-terms:0148";

/** Flips one hex digit at the given position of a hex string. */
const flip = (hex: string, at = 0) => hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);

describe("sealed boxes", () => {
  it("round-trips text and bytes for the right key and context", async () => {
    const arbiter = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    expect(await openText(box, arbiter.privateKey, CONTEXT)).toBe(terms);

    const bytes = crypto.getRandomValues(new Uint8Array(4096));
    expect(await open(await seal(bytes, arbiter.publicKey, CONTEXT), arbiter.privateKey, CONTEXT)).toEqual(bytes);
  });

  it("never stores the plaintext and uses a fresh nonce and ephemeral key every time", async () => {
    const arbiter = await generateKeyPair();
    const a = await seal(terms, arbiter.publicKey, CONTEXT);
    const b = await seal(terms, arbiter.publicKey, CONTEXT);
    expect(JSON.stringify(a)).not.toContain("funds-leave");
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.epk).not.toBe(b.epk);
    expect(a.ct).not.toBe(b.ct);
  });

  it("seals one plaintext to several recipients, each opening only their own box", async () => {
    const arbiter = await generateKeyPair();
    const requester = await generateKeyPair();
    const bundle = await sealFor(terms, { arbiter: arbiter.publicKey, requester: requester.publicKey }, CONTEXT);
    expect(await openText(bundle.arbiter, arbiter.privateKey, CONTEXT)).toBe(terms);
    expect(await openText(bundle.requester, requester.privateKey, CONTEXT)).toBe(terms);
    await expect(open(bundle.requester, arbiter.privateKey, CONTEXT)).rejects.toThrow(SealError);
  });

  it("fails with the wrong key", async () => {
    const arbiter = await generateKeyPair();
    const stranger = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    await expect(open(box, stranger.privateKey, CONTEXT)).rejects.toThrow(SealError);
  });

  it("fails when opened under another context (no replay as something else)", async () => {
    const arbiter = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    await expect(open(box, arbiter.privateKey, "task-terms:0149")).rejects.toThrow(SealError);
    await expect(open(box, arbiter.privateKey, "exploit:0148")).rejects.toThrow(SealError);
  });

  it("detects a change to any field of the box", async () => {
    const arbiter = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    const variants: SealedBox[] = [
      { ...box, ct: flip(box.ct, 10) },
      { ...box, ct: flip(box.ct, box.ct.length - 1) }, // the GCM tag
      { ...box, nonce: flip(box.nonce) },
      { ...box, epk: flip(box.epk, 5) },
      { ...box, to: flip(box.to, 5) },
    ];
    for (const changed of variants) await expect(open(changed, arbiter.privateKey, CONTEXT)).rejects.toThrow(SealError);
  });

  it("rejects malformed boxes and contexts with a clear error", async () => {
    const arbiter = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    await expect(open({ ...box, nonce: "zz" }, arbiter.privateKey, CONTEXT)).rejects.toThrow(/not hex/);
    await expect(open({ ...box, v: 2 } as unknown as SealedBox, arbiter.privateKey, CONTEXT)).rejects.toThrow(/Unsupported/);
    await expect(seal(terms, arbiter.publicKey, "has spaces")).rejects.toThrow(/Context/);
    await expect(seal(terms, "abcd", CONTEXT)).rejects.toThrow(/32 bytes/);
  });

  it("lets the arbiter store its key and load it again", async () => {
    const arbiter = await generateKeyPair(true);
    const stored = await exportPrivateKey(arbiter.privateKey);
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    expect(await openText(box, await importPrivateKey(stored), CONTEXT)).toBe(terms);
  });

  it("does not let a one-time (non-extractable) key be exported", async () => {
    const browserKey = await generateKeyPair(false);
    await expect(exportPrivateKey(browserKey.privateKey)).rejects.toThrow();
  });

  it("hashes a box stably, and any change changes the hash", async () => {
    const arbiter = await generateKeyPair();
    const box = await seal(terms, arbiter.publicKey, CONTEXT);
    expect(await boxHash(box)).toBe(await boxHash({ ...box }));
    expect(await boxHash({ ...box, ct: flip(box.ct, 3) })).not.toBe(await boxHash(box));
    expect(await boxHash(box)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("keyPairFromSeed", () => {
  it("gives the same working key pair for the same seed, a different one for another seed", async () => {
    const seed = new Uint8Array(32).fill(7);
    const a = await keyPairFromSeed(seed);
    const b = await keyPairFromSeed(new Uint8Array(seed));
    const other = await keyPairFromSeed(new Uint8Array(32).fill(8));
    expect(a.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(b.publicKey).toBe(a.publicKey);
    expect(other.publicKey).not.toBe(a.publicKey);
    const box = await seal("hello", a.publicKey, "task-terms:x");
    expect(await openText(box, b.privateKey, "task-terms:x")).toBe("hello");
    await expect(openText(box, other.privateKey, "task-terms:x")).rejects.toThrow();
  });

  it("refuses a seed that is not 32 bytes", async () => {
    await expect(keyPairFromSeed(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
  });
});


describe("sealingSignatureProblem", () => {
  it("accepts ordinary signatures, asks smart ones twice, and refuses changing or undeployed ones", async () => {
    const { sealingSignatureProblem } = await import("../src/identity.ts");
    const ecdsa = `0x${"ab".repeat(65)}` as const;
    const smart = `0x${"cd".repeat(200)}` as const;
    expect(sealingSignatureProblem(ecdsa)).toBeNull();
    expect(sealingSignatureProblem(smart)).toBe("check-again");
    expect(sealingSignatureProblem(smart, smart)).toBeNull();
    expect(sealingSignatureProblem(smart, `0x${"ef".repeat(200)}`)).toMatch(/differently each time/);
    expect(sealingSignatureProblem(`0x${"12".repeat(100)}${"6492".repeat(16)}`)).toMatch(/not deployed/);
  });
});

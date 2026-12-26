// v3 sealing keys: the X-Wing seed mixes the wallet signature with a local secret (docs/plan-pq-v3.md).

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256, toBytes } from "viem";
import {
  findOwnBox,
  newSealingSecret,
  openAnyText,
  parseSealingSecret,
  sealTo,
  sealingBackup,
  sealingKeyFromSignature,
  sealingKeyV2FromSignature,
  sealingKeyV3FromSignature,
  sealingSecretToHex,
  xwingKeyPairFromSeed,
} from "../src/index.ts";
import { loadSealingSecretFile } from "../src/secret-file.ts";

const signature = `0x${"ab".repeat(65)}` as const;
const otherSignature = `0x${"cd".repeat(65)}` as const;
const secret = new Uint8Array(32).map((_, i) => i + 1);
const address = "0x1111111111111111111111111111111111111111" as const;

describe("v3 key from signature + local secret", () => {
  it("follows the published formula", async () => {
    const seed = toBytes(sha256(new Uint8Array([...toBytes("enclaus-sealing-key:v3|"), ...toBytes(signature), ...secret])));
    const expected = await xwingKeyPairFromSeed(seed);
    const key = await sealingKeyV3FromSignature(signature, secret);
    expect(key.publicKey).toBe(expected.publicKey);
    expect(key.keyId).toBe(expected.keyId);
  });

  it("is repeatable and differs from v2 and from other secrets or signatures", async () => {
    const a = await sealingKeyV3FromSignature(signature, secret);
    const b = await sealingKeyV3FromSignature(signature, secret);
    expect(a.publicKey).toBe(b.publicKey);
    const v2 = await sealingKeyV2FromSignature(signature);
    expect(a.publicKey).not.toBe(v2.publicKey);
    const otherSecret = await sealingKeyV3FromSignature(signature, newSealingSecret());
    expect(otherSecret.publicKey).not.toBe(a.publicKey);
    const otherWallet = await sealingKeyV3FromSignature(otherSignature, secret);
    expect(otherWallet.publicKey).not.toBe(a.publicKey);
  });

  it("refuses a short or all-zero secret", async () => {
    await expect(async () => sealingKeyV3FromSignature(signature, new Uint8Array(31).fill(1))).rejects.toThrow(/32 bytes/);
    await expect(async () => sealingKeyV3FromSignature(signature, new Uint8Array(32))).rejects.toThrow(/zeros/);
  });

  it("a box sealed to v3 opens with v3 only, and openAny picks the key the box names", async () => {
    const v1 = await sealingKeyFromSignature(signature);
    const v2 = await sealingKeyV2FromSignature(signature);
    const v3 = await sealingKeyV3FromSignature(signature, secret);
    const toV3 = await sealTo("new", v3.publicKey, "ctx");
    const toV2 = await sealTo("old", v2.publicKey, "ctx");
    expect(await openAnyText(toV3, { v1, v2, v3 }, "ctx")).toBe("new");
    expect(await openAnyText(toV2, { v1, v2, v3 }, "ctx")).toBe("old");
    await expect(openAnyText(toV3, { v1, v2 }, "ctx")).rejects.toThrow();
  });

  it("findOwnBox prefers v3, then v2, then v1", async () => {
    const v1 = await sealingKeyFromSignature(signature);
    const v2 = await sealingKeyV2FromSignature(signature);
    const v3 = await sealingKeyV3FromSignature(signature, secret);
    const boxes = [{ to: v1.publicKey, n: 1 }, { to: v2.keyId, n: 2 }, { to: v3.keyId, n: 3 }, { to: "someone", n: 4 }];
    expect(findOwnBox(boxes, { v1, v2, v3 })?.n).toBe(3);
    expect(findOwnBox(boxes, { v1, v2 })?.n).toBe(2);
    expect(findOwnBox(boxes.slice(0, 1), { v1, v2, v3 })?.n).toBe(1);
    expect(findOwnBox([{ to: "someone" }], { v1, v2, v3 })).toBeUndefined();
  });
});

describe("sealing secret text and backup file", () => {
  it("reads hex with or without 0x and round-trips a backup", async () => {
    const hex = sealingSecretToHex(secret);
    expect(parseSealingSecret(hex)).toEqual(secret);
    expect(parseSealingSecret(`0x${hex}\n`)).toEqual(secret);
    const key = await sealingKeyV3FromSignature(signature, secret);
    const backup = JSON.stringify(sealingBackup(address, secret, key.keyId));
    expect(parseSealingSecret(backup, address)).toEqual(secret);
    expect(parseSealingSecret(backup)).toEqual(secret);
  });

  it("refuses a backup for another wallet, junk and bad hex", () => {
    const backup = JSON.stringify(sealingBackup(address, secret, "id"));
    expect(() => parseSealingSecret(backup, "0x2222222222222222222222222222222222222222")).toThrow(/not 0x2222/);
    expect(() => parseSealingSecret('{"kind":"other"}')).toThrow(/not an Enclaus/);
    expect(() => parseSealingSecret("{nope")).toThrow(/JSON/);
    expect(() => parseSealingSecret("abcd")).toThrow(/64 hex/);
    expect(() => parseSealingSecret("00".repeat(32))).toThrow(/zeros/);
  });
});

describe("sealing secret file (node)", () => {
  it("creates once with mode 600, then reads the same secret and never overwrites", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "enclaus-secret-"));
    try {
      const file = path.join(dir, "agent-key.txt.sealing");
      await expect(loadSealingSecretFile(file, { create: false })).rejects.toThrow(/does not exist/);
      const first = await loadSealingSecretFile(file, { create: true });
      expect(first.created).toBe(true);
      const second = await loadSealingSecretFile(file, { create: true });
      expect(second.created).toBe(false);
      expect(second.secret).toEqual(first.secret);
      expect((await readFile(file, "utf8")).trim()).toBe(sealingSecretToHex(first.secret));
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts a browser backup file for the same wallet", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "enclaus-secret-"));
    try {
      const file = path.join(dir, "backup.json");
      await writeFile(file, JSON.stringify(sealingBackup(address, secret, "id")));
      expect((await loadSealingSecretFile(file, { create: false, address })).secret).toEqual(secret);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

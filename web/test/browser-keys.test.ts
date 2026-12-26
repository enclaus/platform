// The browser's v3 sealing key flow (lib/client/keys.ts) with the wallet and IndexedDB replaced by
// stand-ins: nothing is sealed to the person's own key before a backed-up secret exists, a backup
// imports on a "new device", and a backup for another wallet or a different secret is refused.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sealingKeyMessage, sealingKeyV2FromSignature, sealingKeyV3FromSignature } from "@enclaus/core";

const account = privateKeyToAccount(generatePrivateKey());
const storage = new Map<string, unknown>();

vi.mock("../lib/client/wallet", () => ({
  walletFor: async () => ({ client: { signMessage: ({ message }: { message: string }) => account.signMessage({ message }) }, account: account.address }),
}));
vi.mock("../lib/client/sealing-secret-store", () => ({
  readSealingSecret: async (address: string) => storage.get(address.toLowerCase()) ?? null,
  writeSealingSecret: async (record: { address: string }) => void storage.set(record.address.toLowerCase(), { ...record, address: record.address.toLowerCase() }),
}));

/** A fresh copy of the module: its in-memory cache is per tab, so a new import is a new tab. */
async function freshTab() {
  vi.resetModules();
  return import("../lib/client/keys.ts");
}

const arbiter = { sealingPublicKey: "00".repeat(32), sealingPublicKeyV2: "ab".repeat(1216) };

beforeEach(() => storage.clear());

describe("browser sealing keys (v3)", () => {
  it("refuses to seal to the own key until a secret exists and its backup is confirmed", async () => {
    const keys = await freshTab();
    await expect(keys.sealingPlan(arbiter, account.address)).rejects.toMatchObject({ need: "missing" });
    expect((await keys.unlockKey(account.address)).v3).toBeNull();

    const backup = await keys.createSealingSecret(account.address);
    expect(backup).toMatchObject({ kind: "enclaus-sealing-secret", address: account.address.toLowerCase() });
    await expect(keys.sealingPlan(arbiter, account.address)).rejects.toMatchObject({ need: "not-backed-up" });
    expect(await keys.sealingSecretStatus(account.address)).toBe("not-backed-up");

    await keys.confirmSealingBackup(account.address);
    const plan = await keys.sealingPlan(arbiter, account.address);
    const signature = await account.signMessage({ message: sealingKeyMessage(account.address) });
    const secret = Uint8Array.from(backup.secret.match(/../g)!.map((pair) => parseInt(pair, 16)));
    expect(plan.ownKey).toBe((await sealingKeyV3FromSignature(signature, secret)).publicKey);
    expect(plan.ownKey).not.toBe((await sealingKeyV2FromSignature(signature)).publicKey);
    expect(plan.arbiterKey).toBe(arbiter.sealingPublicKeyV2);
    await expect(keys.createSealingSecret(account.address)).rejects.toThrow(/already has a sealing secret/);
  });

  it("a new device imports the backup and gets the same v3 key", async () => {
    const first = await freshTab();
    const backup = await first.createSealingSecret(account.address);
    await first.confirmSealingBackup(account.address);
    const before = (await first.unlockKey(account.address)).v3!.keyId;

    storage.clear(); // another browser: nothing stored
    const second = await freshTab();
    expect((await second.unlockKey(account.address)).v3).toBeNull();
    await second.importSealingSecret(account.address, JSON.stringify(backup));
    expect((await second.unlockKey(account.address)).v3!.keyId).toBe(before);
    await expect(second.sealingPlan(arbiter, account.address)).resolves.toMatchObject({ ownKey: expect.any(String) });
  });

  it("refuses a backup for another wallet, a tampered key id, and replacing a different stored secret", async () => {
    const keys = await freshTab();
    const other = privateKeyToAccount(generatePrivateKey());
    const foreign = { kind: "enclaus-sealing-secret", v: 1, address: other.address.toLowerCase(), secret: "11".repeat(32), keyId: "x", createdAt: "", note: "" };
    await expect(keys.importSealingSecret(account.address, JSON.stringify(foreign))).rejects.toThrow(/for wallet/);
    const wrongId = { ...foreign, address: account.address.toLowerCase() };
    await expect(keys.importSealingSecret(account.address, JSON.stringify(wrongId))).rejects.toThrow(/another wallet/);

    await keys.createSealingSecret(account.address);
    await expect(keys.importSealingSecret(account.address, "22".repeat(32))).rejects.toThrow(/different sealing secret/);
  });
});

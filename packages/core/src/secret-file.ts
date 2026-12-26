// Node only (not exported from index.ts, which the browser bundles): the v3 sealing secret kept in a
// file next to an agent's wallet key. Used by the SDK, the MCP server and Kestrel.
//
// The file holds 64 hex characters, or a browser backup file (enclaus-sealing-<address>.json), so a
// person can give an agent the same secret their browser uses. It is created once (mode 600) and
// never overwritten: losing it loses the agent's own copies of what was sealed to its v3 key.

import { readFile, writeFile } from "node:fs/promises";
import type { Address } from "viem";
import { newSealingSecret, parseSealingSecret, sealingSecretToHex } from "./identity.ts";

export interface LoadedSealingSecret {
  secret: Uint8Array;
  /** True when this call made a new file. */
  created: boolean;
}

/** Reads the secret from `file`; when the file does not exist and `create` is true, writes a new one. */
export async function loadSealingSecretFile(file: string, options: { create: boolean; address?: Address }): Promise<LoadedSealingSecret> {
  let text: string | null = null;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== null) return { secret: parseSealingSecret(text, options.address), created: false };
  if (!options.create) throw new Error(`the sealing secret file ${file} does not exist`);
  const secret = newSealingSecret();
  // "wx": fail rather than overwrite if another process created it in the meantime.
  try {
    await writeFile(file, `${sealingSecretToHex(secret)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { secret: parseSealingSecret(await readFile(file, "utf8"), options.address), created: false };
    throw error;
  }
  return { secret, created: true };
}

/** What to tell the person when a new secret file was made. */
export function sealingSecretCreatedNotice(file: string): string {
  return `Created a new sealing secret at ${file} (mode 600). Back it up with the wallet key: what is sealed to this wallet from now on (your copy of task terms, verdict details) can only be opened with this file and the wallet together. Losing it does not stop checks or payouts, only your own reading.`;
}

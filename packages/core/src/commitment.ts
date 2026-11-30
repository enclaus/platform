// The on-chain commitment to a task's sealed terms.
// Only this hash goes on chain (in the escrow agreement); the terms themselves stay sealed.
// commitment = keccak256( "enclaus-terms:v1:" ‖ canonical JSON of the terms ‖ 32-byte salt )
// The random salt stops anyone from confirming a guess about the terms by hashing it themselves.

import { type Hex, concat, isHex, keccak256, size, stringToBytes, toHex } from "viem";

const DOMAIN = "enclaus-terms:v1:";

/**
 * JSON with object keys sorted at every level, so the same terms always give the same bytes,
 * whatever order a client built them in. Rejects values JSON cannot round-trip exactly.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`Cannot commit to a non-finite number: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  // bigint, function, symbol, undefined at the top level: not representable in the terms.
  throw new TypeError(`Cannot commit to a value of type ${typeof value}`);
}

export function termsCommitment(terms: Record<string, unknown>, salt: Hex): Hex {
  if (!isHex(salt) || size(salt) !== 32) throw new TypeError("salt must be 32 bytes of hex");
  return keccak256(concat([toHex(stringToBytes(DOMAIN)), toHex(stringToBytes(canonicalJson(terms))), salt]));
}

/** A fresh random 32-byte salt from the platform's secure random source (browser and Node). */
export function randomSalt(): Hex {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

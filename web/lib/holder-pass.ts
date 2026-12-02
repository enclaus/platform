// The holder pass text and encoding, for free Kestrel scans. Must match scan-api/src/holder-pass.ts and
// packages/sdk/src/holder-pass.ts exactly (a scan-api test compares all three): the scan API verifies a
// signature over this same text.
import { type Address, type Hex, getAddress } from "viem";

export const SCAN_API_URL = "https://kestrel.enclaus.dev";

/** The end of the UTC day that `unixSeconds` falls in (the next 00:00:00Z): how long a pass lasts. */
export function endOfUtcDay(unixSeconds: bigint): bigint {
  return (unixSeconds / 86_400n + 1n) * 86_400n;
}

/** The exact text a holder signs. */
export function holderPassMessage(wallet: Address, validUntil: bigint): string {
  const until = new Date(Number(validUntil) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return `Enclaus holder pass\nWallet: ${getAddress(wallet)}\nValid until: ${until}`;
}

/** The X-Holder-Pass header value. */
export function encodeHolderPass(wallet: Address, validUntil: bigint, signature: Hex): string {
  return `${getAddress(wallet)}.${validUntil}.${signature}`;
}

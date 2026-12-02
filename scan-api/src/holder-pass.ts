// Holder pass: one signed message that says "this wallet holds the Enclaus token", good until the end
// of the UTC day it was made. It lets a holder take their free Kestrel scans without a transaction.
//
//   message:  Enclaus holder pass\nWallet: 0x…\nValid until: 2026-12-03T00:00:00Z
//   header:   X-Holder-Pass: <wallet>.<validUntil, unix seconds>.<signature>
//
// The pass only proves who signed and until when. Whether the wallet holds enough tokens is read on
// chain at the moment of each scan, and the free count is kept per wallet per UTC day (free-quota.ts),
// so a copied pass can only spend that wallet's own free scans for that day.
import { type Address, type Hex, getAddress, isAddress, isHex } from "viem";

/** Longest a pass may be valid: until the end of the current UTC day, plus a little clock slack. */
const MAX_LIFETIME_SECONDS = 86_400n + 300n;

export class HolderPassError extends Error {}

export interface HolderPass {
  wallet: Address;
  validUntil: bigint;
  signature: Hex;
}

/** The end of the UTC day that `unixSeconds` falls in (the next 00:00:00Z). */
export function endOfUtcDay(unixSeconds: bigint): bigint {
  return (unixSeconds / 86_400n + 1n) * 86_400n;
}

/** The UTC date (YYYY-MM-DD) of `unixSeconds`: the key the free counter resets on. */
export function utcDay(unixSeconds: bigint): string {
  return new Date(Number(unixSeconds) * 1000).toISOString().slice(0, 10);
}

/** The exact text a holder signs. Shared with the SDK and the web page so all three sign the same thing. */
export function holderPassMessage(wallet: Address, validUntil: bigint): string {
  const until = new Date(Number(validUntil) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return `Enclaus holder pass\nWallet: ${getAddress(wallet)}\nValid until: ${until}`;
}

export function encodeHolderPass(pass: HolderPass): string {
  return `${getAddress(pass.wallet)}.${pass.validUntil}.${pass.signature}`;
}

/** Reads the header; throws HolderPassError with a plain reason when it is malformed. */
export function parseHolderPass(header: string): HolderPass {
  const [wallet, until, signature, ...rest] = header.trim().split(".");
  if (rest.length || !wallet || !until || !signature) throw new HolderPassError("holder pass must be <wallet>.<validUntil>.<signature>");
  if (!isAddress(wallet)) throw new HolderPassError("holder pass wallet is not an address");
  if (!/^\d{1,12}$/.test(until)) throw new HolderPassError("holder pass validUntil must be unix seconds");
  if (!isHex(signature) || signature.length < 132) throw new HolderPassError("holder pass signature is not a hex signature");
  return { wallet: getAddress(wallet), validUntil: BigInt(until), signature };
}

/** Checks lifetime and signature. `verify` is viem's verifyMessage on a chain client, which also
 *  accepts smart-contract wallets (ERC-1271); any failure to check counts as not valid. */
export async function verifyHolderPass(
  pass: HolderPass,
  now: bigint,
  verify: (args: { address: Address; message: string; signature: Hex }) => Promise<boolean>,
): Promise<void> {
  if (pass.validUntil <= now) throw new HolderPassError("holder pass expired: sign a new one");
  if (pass.validUntil - now > MAX_LIFETIME_SECONDS) throw new HolderPassError("holder pass is valid for too long: it may last until the end of the current UTC day only");
  const ok = await verify({ address: pass.wallet, message: holderPassMessage(pass.wallet, pass.validUntil), signature: pass.signature }).catch(() => false);
  if (!ok) throw new HolderPassError("holder pass signature does not match the wallet");
}

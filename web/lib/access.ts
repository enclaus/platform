// Closed pilot: when ALLOWED_WALLETS is set (comma-separated addresses), only those wallets can sign
// in and act. Unset or empty means open to everyone. Reading pages stays public either way.
import type { Address } from "viem";
import { optionalEnv } from "./env";

export const PILOT_MESSAGE = "Enclaus is in a closed pilot. This wallet is not on the list yet.";

export function isAllowed(address: Address): boolean {
  const list = optionalEnv("ALLOWED_WALLETS");
  if (!list) return true;
  return list.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean).includes(address.toLowerCase());
}

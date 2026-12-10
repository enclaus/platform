// The attack surface of a contract already live on Robinhood Chain, from its verified ABI. Kestrel
// needs the function list to generate candidates; for a fork task it reads the ABI by address rather
// than compiling source. Blockscout's PRO API (api.blockscout.com) is the source, chain 4663.
import type { Address } from "viem";
import { type TargetFunction, functionsFromAbi } from "./surface.ts";

const BLOCKSCOUT = "https://api.blockscout.com";
const CHAIN_ID = 4663;

export class DeployedLookupError extends Error {}

interface BlockscoutContract {
  abi?: unknown[];
  name?: string;
  language?: string;
}

/**
 * The target's functions, read from its verified ABI by address. Throws DeployedLookupError when the
 * contract is not verified or the lookup is unavailable. `fetchImpl` and `blockscoutKey` are seams.
 */
export async function surfaceByAddress(
  address: Address,
  options: { blockscoutKey?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ surface: TargetFunction[]; name: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = (options.blockscoutKey ?? process.env.SCAN_BLOCKSCOUT_API_KEY ?? "").trim();
  if (!key) throw new DeployedLookupError("no Blockscout API key to read the deployed contract's ABI (set SCAN_BLOCKSCOUT_API_KEY)");
  const url = `${BLOCKSCOUT}/${CHAIN_ID}/api/v2/smart-contracts/${address}?apikey=${encodeURIComponent(key)}`;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { accept: "application/json" } });
  } catch {
    throw new DeployedLookupError("the Blockscout lookup could not be reached");
  }
  if (response.status === 404) throw new DeployedLookupError(`${address} is not a verified contract on Robinhood Chain`);
  if (!response.ok) throw new DeployedLookupError(`the Blockscout lookup answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as BlockscoutContract | null;
  if ((body?.language ?? "solidity").toLowerCase() !== "solidity") throw new DeployedLookupError(`${address} is not a Solidity contract Kestrel can read`);
  if (!Array.isArray(body?.abi) || body.abi.length === 0) throw new DeployedLookupError(`${address} has no verified ABI`);
  const name = body.name ?? "Contract";
  return { surface: functionsFromAbi(body.abi, name), name };
}

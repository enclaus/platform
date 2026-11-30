// Who may sign in and act (reading pages is public either way):
//   - nothing configured: everyone;
//   - ALLOWED_WALLETS (comma-separated): those wallets;
//   - TOKEN_ADDRESS + TOKEN_ACCESS_MIN: also any wallet holding at least that many tokens.
// The token check reads the signing wallet's balance only: tokens held by another address (for
// example a smart account used for trading) do not count.
import { type Address, formatUnits, getAddress, isAddress, parseAbi, parseUnits } from "viem";
import { chainClient } from "./chain";
import { optionalEnv } from "./env";

export interface AccessRules {
  allowList: string[];
  token: { address: Address; minTokens: string } | null;
}

export interface TokenFacts {
  symbol: string;
  decimals: number;
  balance: bigint;
}

/** Pure decision, so it can be tested without a chain. */
export function decideAccess(address: Address, rules: AccessRules, facts: TokenFacts | null): boolean {
  if (rules.allowList.length === 0 && !rules.token) return true;
  if (rules.allowList.includes(address.toLowerCase())) return true;
  if (rules.token && facts) return facts.balance >= parseUnits(rules.token.minTokens, facts.decimals);
  return false;
}

export function accessRules(): AccessRules {
  const allowList = optionalEnv("ALLOWED_WALLETS").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const address = optionalEnv("TOKEN_ADDRESS");
  const minTokens = optionalEnv("TOKEN_ACCESS_MIN");
  const token = address && isAddress(address) && /^\d+(\.\d+)?$/.test(minTokens) ? { address: getAddress(address), minTokens } : null;
  return { allowList, token };
}

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

async function tokenFacts(token: Address, holder: Address): Promise<TokenFacts | null> {
  try {
    const client = chainClient();
    const [symbol, decimals, balance] = await Promise.all([
      client.readContract({ address: token, abi: erc20, functionName: "symbol" }),
      client.readContract({ address: token, abi: erc20, functionName: "decimals" }),
      client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [holder] }),
    ]);
    return { symbol, decimals, balance };
  } catch {
    return null; // chain unreachable: no token access this time (the allow list still works)
  }
}

/** Whether this wallet may sign in and act, and if not, a message that says how to get in. */
export async function checkAccess(address: Address): Promise<{ allowed: boolean; message: string }> {
  const rules = accessRules();
  const onList = rules.allowList.includes(address.toLowerCase());
  const facts = rules.token && !onList ? await tokenFacts(rules.token.address, address) : null;
  const allowed = decideAccess(address, rules, facts);
  if (allowed) return { allowed, message: "" };
  if (rules.token && facts) {
    return {
      allowed,
      message: `Enclaus is in a closed pilot. Hold at least ${rules.token.minTokens} ${facts.symbol} in this wallet to join (it holds ${formatUnits(facts.balance, facts.decimals)}).`,
    };
  }
  return { allowed, message: "Enclaus is in a closed pilot. This wallet is not on the list yet." };
}

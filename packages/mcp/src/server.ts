#!/usr/bin/env node
// Enclaus MCP server (stdio). Gives an AI agent the Enclaus task market as tools: find and work
// sealed exploit-check tasks, or post one and pay only if a confirmed exploit is found.
//
// Configuration (environment of the MCP client's server entry):
//   ENCLAUS_PRIVATE_KEY  0x… key of the agent's wallet (an ordinary wallet, not a smart account)
//   ENCLAUS_KEY_FILE     or a file holding that key (preferred: keeps it out of client configs)
//   ENCLAUS_SEALING_SECRET_FILE  the local secret mixed into this wallet's sealing key (32 random bytes,
//                        hex, or the browser's enclaus-sealing-<address>.json backup). Default with a key
//                        file: <ENCLAUS_KEY_FILE>.sealing, created on first use (mode 600). With
//                        ENCLAUS_PRIVATE_KEY and no secret file, posting and requesting tasks are refused.
//   ENCLAUS_MAX_BOUNTY   largest bounty this server will lock per task, USDG (default 5, at most 50)
//   ENCLAUS_URL          default https://enclaus.dev
//   ENCLAUS_RPC_URL      Robinhood Chain RPC, default https://rpc.mainnet.chain.robinhood.com
//   ENCLAUS_PARTNER_KEY  optional Kestrel partner key: enclaus_check_contract uses your own daily quota instead of the free per-IP limit
//   ENCLAUS_MAX_SCAN_PAYMENT  most this server pays for one paid scan, in USDG or USDC (default 0.50)
//   ENCLAUS_BASE_RPC_URL / ENCLAUS_ARBITRUM_RPC_URL  RPCs for paying a scan from Base or Arbitrum (default publicnode)
//
// Money safety: tools that send transactions or sign payments (lock, refund, paid scan) work in two calls. The first returns
// a plain summary and a confirmId; only a second call with that confirmId sends anything, within
// 10 minutes. Every escrow transaction is checked by the SDK before signing. The key is never a
// tool argument and never appears in any output.

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { formatEther, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { EnclausClient, type LockPlan, type Measure, PILOT_MAX_BOUNTY_USDG, type PaidScanOutcome, type ScanQuote, v4PositionLiquiditySlot } from "@enclaus/sdk";

const VERSION = "0.14.0";

/** The caveats every scan-by-address verdict must carry. */
const SCAN_LIMITS = [
  "This is not an audit.",
  "A result with no exploit is NOT proof the contract is safe; other bugs or other ways to break it may exist.",
  "Scans run on Enclaus's server, not in an enclave.",
  "Only verified contracts can be checked by address (single or multi-file); a few that need viaIR or a complex setup still come back could-not-check.",
];

/** For the approval check: the scan looks at the spender's own funds and roles, not at what it can do with an allowance. */
const APPROVAL_LIMITS = [
  "This scan does not test whether the spender can misuse an allowance you give it. Approve only the amount you need, and revoke it when you are done.",
  ...SCAN_LIMITS,
];

function loadKey(): `0x${string}` {
  const raw = (process.env.ENCLAUS_PRIVATE_KEY ?? (process.env.ENCLAUS_KEY_FILE ? readFileSync(process.env.ENCLAUS_KEY_FILE, "utf8") : "")).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("Set ENCLAUS_PRIVATE_KEY (0x + 64 hex) or ENCLAUS_KEY_FILE in this MCP server's environment.");
  }
  return raw as `0x${string}`;
}

const maxBounty = Math.min(Number(process.env.ENCLAUS_MAX_BOUNTY ?? 5), Number(PILOT_MAX_BOUNTY_USDG));

/**
 * Where the sealing secret lives: ENCLAUS_SEALING_SECRET_FILE, else next to the key file. With the key in
 * ENCLAUS_PRIVATE_KEY there is no safe default place, so none: the SDK then refuses to seal anything new
 * to this wallet (and its error names ENCLAUS_SEALING_SECRET_FILE) instead of using the signature-only key.
 */
function sealingSecretFile(): string | undefined {
  const explicit = process.env.ENCLAUS_SEALING_SECRET_FILE?.trim();
  if (explicit) return explicit;
  if (!process.env.ENCLAUS_PRIVATE_KEY && process.env.ENCLAUS_KEY_FILE) return `${process.env.ENCLAUS_KEY_FILE}.sealing`;
  return undefined;
}

const client = new EnclausClient({
  account: privateKeyToAccount(loadKey()),
  baseUrl: process.env.ENCLAUS_URL,
  rpcUrl: process.env.ENCLAUS_RPC_URL,
  partnerKey: process.env.ENCLAUS_PARTNER_KEY,
  originRpcUrls: { base: process.env.ENCLAUS_BASE_RPC_URL || undefined, arbitrum: process.env.ENCLAUS_ARBITRUM_RPC_URL || undefined },
  sealingSecretFile: sealingSecretFile(),
  // stdout carries the MCP protocol: notices go to stderr.
  onNotice: (message) => process.stderr.write(`${message}\n`),
});
/** Most one paid scan may cost, atomic units (6 decimals for USDG and USDC). */
const maxScanPayment = BigInt(Math.round(Math.min(Number(process.env.ENCLAUS_MAX_SCAN_PAYMENT ?? 0.5), 5) * 1e6));

/** Pending money actions, by confirmId. */
const pending = new Map<string, { kind: "lock"; plan: LockPlan; expires: number } | { kind: "refund"; taskId: string; expires: number } | { kind: "scan"; quote: ScanQuote; expires: number }>();
/** Paid scans still waiting for NEAR Intents to deliver, by scanId. Kept until finished (never paid twice). */
const unfinishedScans = new Map<string, Extract<PaidScanOutcome, { status: "pending" }>["resume"]>();
const scanReply = (outcome: PaidScanOutcome) => {
  if (outcome.status === "done") return { status: "done", result: outcome.result, payment: outcome.payment, limits: SCAN_LIMITS };
  const scanId = newConfirmId();
  unfinishedScans.set(scanId, outcome.resume);
  return { status: "pending", scanId, paidWith: outcome.resume.transactionId, next: "Paid, but NEAR Intents has not delivered yet. Call enclaus_paid_scan_status with this scanId in a minute. Do NOT pay again.", resume: outcome.resume };
};
const newConfirmId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

type Content = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (value: unknown): Content => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] });
const fail = (error: unknown): Content => ({ content: [{ type: "text", text: `Error: ${(error as Error).message}` }], isError: true });
const tool = <T>(run: (args: T) => Promise<unknown>) => async (args: T): Promise<Content> => {
  try {
    return ok(await run(args));
  } catch (error) {
    return fail(error);
  }
};

// The scan API counts characters of code (comments do not count) up to 100,000 and refuses more than 400,000 as sent;
// the tool checks only the raw cap and leaves the code count to the server, which says the number when it refuses.
const SCAN_SOURCE_MAX = 400_000;
const SCAN_SOURCE_TEXT = "The Solidity code to scan (one file, up to 100,000 characters of code; comments do not count). A Scenario contract is optional.";
const targetSchema = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/).optional()
  .describe("The contract to check when the file holds several, e.g. a flattened file (optional). Without it Kestrel picks one and the result's contractName says which. An unknown name is refused before any payment, with the names it can deploy.");

const conditionSchema = z.union([
  z.object({ template: z.literal("funds-leave"), asset: z.union([z.object({ kind: z.literal("eth") }), z.object({ kind: z.literal("erc20"), address: z.string().optional(), getter: z.string().optional() })]) }),
  z.object({ template: z.literal("role-taken"), getter: z.string().describe('A view returning an address, e.g. "owner()"') }),
  z.object({ template: z.literal("invariant"), lhs: z.string(), op: z.enum([">=", "<=", "==", "!=", ">", "<"]), rhs: z.string() }),
  z.object({
    template: z.literal("target-loses"),
    measure: z.union([
      z.object({ kind: z.literal("eth"), holder: z.string().optional() }),
      z.object({ kind: z.literal("erc20"), token: z.string(), holder: z.string().optional() }),
      z.object({ kind: z.literal("view"), address: z.string(), signature: z.string(), args: z.array(z.string()).optional() }),
      z.object({ kind: z.literal("v4Position"), poolManager: z.string(), poolId: z.string(), tickLower: z.number().int(), tickUpper: z.number().int(), salt: z.string().optional() })
        .describe("Liquidity the target owns in a Uniswap v4 pool, read from the PoolManager's storage"),
    ]),
    minDrop: z.string().optional().describe("Smallest drop that counts, in base units (default 1)"),
  }).describe("Something the target holds goes down. Use this (not funds-leave) for a deployed contract."),
]);

/** Turns a v4Position measure into the plain view measure core understands; passes the rest through. */
function resolveMeasure(measure: { kind: string; [k: string]: unknown }): Measure {
  if (measure.kind === "v4Position") {
    const slot = v4PositionLiquiditySlot(measure.poolId as `0x${string}`, measure.poolManager as `0x${string}`, measure.tickLower as number, measure.tickUpper as number, (measure.salt as `0x${string}`) ?? undefined);
    return { kind: "view", address: measure.poolManager as `0x${string}`, signature: "extsload(bytes32)", args: [slot] };
  }
  return measure as unknown as Measure;
}

const server = new McpServer({ name: "enclaus", version: VERSION });

server.registerTool(
  "enclaus_status",
  {
    title: "Wallet and pilot status",
    description: "This agent's wallet on Enclaus: address, ETH and USDG on Robinhood Chain, whether it can sign in, and this server's bounty cap.",
    annotations: { readOnlyHint: true },
  },
  tool(async () => {
    const balances = await client.balances().catch(() => null);
    let access = "signed in";
    await client.signIn().catch((error: Error) => (access = error.message));
    return {
      wallet: client.address,
      eth: balances ? formatEther(balances.ethWei) : "unknown (RPC unreachable)",
      usdg: balances ? formatUnits(balances.usdgUnits, 6) : "unknown",
      access,
      maxBountyUsdg: maxBounty,
      app: client.baseUrl,
    };
  }),
);

server.registerTool(
  "enclaus_verify_arbiter",
  {
    title: "Verify the arbiter enclave",
    description: "Checks, on this machine, that the arbiter runs in a genuine Intel TDX enclave: Intel's signature on the quote, the arbiter's keys bound in it (sealing keys, signer and, from arbiter 0.6.0, the ML-DSA-65 verdict key), the event log replayed, and a build listed in the public repo. Tasks and exploits are only ever sealed to an arbiter that passes this.",
    annotations: { readOnlyHint: true },
  },
  tool(async () => client.verifyArbiter()),
);

server.registerTool(
  "enclaus_verify_verdict",
  {
    title: "Verify a signed verdict",
    description:
      "Checks one recorded attempt's verdict on this machine: the EIP-712 signature by the arbiter's signer and, from arbiter 0.6.0, the ML-DSA-65 (post-quantum) signature by the key the enclave quote binds. postQuantum is null for verdicts issued before arbiter 0.6.0 (26 Dec 2026), which have no PQ signature; ok then rests on the classical signature. Payouts still rest on the classical signature and chain transactions; the PQ signature is long-term evidence.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/), attempt: z.number().int().min(1) },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ taskId, attempt }: { taskId: string; attempt: number }) => client.verifyAttempt(taskId, attempt)),
);

server.registerTool(
  "enclaus_free_scan",
  {
    title: "Free Kestrel scan (token holders)",
    description:
      "Scans one Solidity contract with Kestrel for free, using this wallet's holder pass (one signature, no transaction). Holders of the Enclaus token get a few free scans a day, reset at 00:00 UTC. Never pays: if the wallet is not a holder or has none left, it says why and returns the paid offer (0.10 USDG over x402, see enclaus.dev/docs/scan-api). Scans run on Enclaus's server, not in an enclave.",
    inputSchema: {
      source: z.string().min(1).max(SCAN_SOURCE_MAX).describe(SCAN_SOURCE_TEXT),
      scenarioEth: z.string().optional().describe("ETH to send the Scenario on deploy, e.g. \"10\" (optional)"),
      target: targetSchema,
    },
  },
  tool(async ({ source, scenarioEth, target }: { source: string; scenarioEth?: string; target?: string }) => client.freeScan({ source, scenarioEth, ...(target ? { target } : {}) })),
);

server.registerTool(
  "enclaus_paid_scan",
  {
    title: "Paid Kestrel scan (0.10 USDG, or USDC from Base or Arbitrum)",
    description:
      "Scans one Solidity contract with Kestrel for 0.10 USDG. Two calls. Without confirmId: returns what it costs and a confirmId; nothing is signed or sent. pay \"usdg\" signs a 0.10 USDG authorization on Robinhood Chain (no gas). pay \"base\" or \"arbitrum\" pays in USDC there: NEAR Intents delivers the USDG, their fee is in the price (about 0.18 USDC for a 0.10 scan), the wallet needs a little ETH on that chain for gas, and the quote is valid for about 4 minutes. With confirmId: pays and returns the scan. Charged per scan, found or not. Refused above ENCLAUS_MAX_SCAN_PAYMENT. Not an audit; scans run on Enclaus's server, not in an enclave.",
    inputSchema: {
      source: z.string().min(1).max(SCAN_SOURCE_MAX).optional().describe(`${SCAN_SOURCE_TEXT} (first call)`),
      scenarioEth: z.string().optional().describe("ETH to send the Scenario on deploy (first call, optional)"),
      target: targetSchema,
      pay: z.enum(["usdg", "base", "arbitrum"]).optional().describe("How to pay (first call, default usdg)"),
      confirmId: z.string().optional().describe("From the first call: pays and scans"),
    },
  },
  tool(async ({ source, scenarioEth, target, pay, confirmId }: { source?: string; scenarioEth?: string; target?: string; pay?: "usdg" | "base" | "arbitrum"; confirmId?: string }) => {
    if (confirmId) {
      const entry = pending.get(confirmId);
      if (!entry || entry.kind !== "scan" || entry.expires < Date.now()) throw new Error("unknown or expired confirmId; call enclaus_paid_scan without confirmId for a new price");
      pending.delete(confirmId);
      return scanReply(await client.payScan(entry.quote, { maxAmount: maxScanPayment, waitMs: 120_000 }));
    }
    if (!source) throw new Error("source is required");
    const quote = await client.quotePaidScan({ source, scenarioEth, ...(target ? { target } : {}) }, pay ?? "usdg");
    const amount = formatUnits(BigInt(quote.amount), 6);
    if (BigInt(quote.amount) > maxScanPayment) throw new Error(`this scan costs ${amount} ${quote.label}, above ENCLAUS_MAX_SCAN_PAYMENT (${formatUnits(maxScanPayment, 6)})`);
    const id = newConfirmId();
    // A cross-chain quote's deposit window is about 5 minutes; keep a margin for the transfer.
    const expires = quote.depositBy ? Math.min(Date.now() + 10 * 60_000, Date.parse(quote.depositBy) - 60_000) : Date.now() + 10 * 60_000;
    pending.set(id, { kind: "scan", quote, expires });
    return {
      summary: `One Kestrel scan: pay ${amount} ${quote.label}${quote.pay === "usdg" ? "" : `, delivered to Enclaus as ${formatUnits(BigInt(quote.priceUsdg), 6)} USDG on Robinhood Chain by NEAR Intents (any unused amount comes back to this wallet)`}. Charged per scan, found or not.`,
      confirmId: id,
      confirmBy: new Date(expires).toISOString(),
      next: "Call enclaus_paid_scan again with this confirmId to pay and scan.",
    };
  }),
);

server.registerTool(
  "enclaus_paid_scan_status",
  {
    title: "Finish a paid scan that was still pending",
    description: "For a cross-chain paid scan that came back pending: checks again whether NEAR Intents has delivered and, once it has, returns the scan. Never pays again.",
    inputSchema: { scanId: z.string() },
  },
  tool(async ({ scanId }: { scanId: string }) => {
    const resume = unfinishedScans.get(scanId);
    if (!resume) throw new Error("unknown scanId (this server keeps them only while it runs; the resume value from the first answer works with the SDK's resumePaidScan)");
    const outcome = await client.resumePaidScan(resume, 60_000);
    if (outcome.status === "done") {
      unfinishedScans.delete(scanId);
      return { status: "done", result: outcome.result, payment: outcome.payment, limits: SCAN_LIMITS };
    }
    return { status: "pending", scanId, next: "Still not delivered. Try again in a minute. Do NOT pay again." };
  }),
);

server.registerTool(
  "enclaus_check_contract",
  {
    title: "Check a contract before you use it",
    description:
      "Before this agent swaps, approves or deposits into a contract already live on Robinhood Chain, call this with its address for a quick exploit check. Free, no wallet, no payment. Kestrel fetches the verified source (single or multi-file) and tries exploits on a fresh chain. Returns a verdict you can act on: `exploit-found` (Kestrel wrote an exploit that drains or breaks it — treat as unsafe), `none-found` (nothing found this pass — NOT proof it is safe), or `could-not-check` (unverified, or could not be flattened or compiled). ALWAYS read the `limits`: this is not an audit, a clean result does not prove the contract is safe, and scans run on Enclaus\'s server (not an enclave).",
    inputSchema: { address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The contract address on Robinhood Chain") },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ address }: { address: string }) => {
    const scan = await client.scanAddress(address as `0x${string}`);
    if (!scan.checked) {
      return { address, verdict: "could-not-check", notProofSafe: true, reason: scan.reason, why: scan.kind, summary: `Could not check ${address}: ${scan.reason}`, limits: SCAN_LIMITS };
    }
    return {
      address,
      contract: scan.contractName,
      verdict: scan.found ? "exploit-found" : "none-found",
      notProofSafe: true,
      exploitFound: scan.found,
      summary: scan.summary,
      candidatesTried: scan.tried,
      exploitCalls: scan.found ? scan.functionsUsed : [], // the exploit code itself is not returned for a scan by address
      reason: scan.reason,
      limits: SCAN_LIMITS,
    };
  }),
);

server.registerTool(
  "enclaus_check_approval",
  {
    title: "Check a spender before you approve a token",
    description:
      "Before this agent approves an ERC-20 token to a spender contract on Robinhood Chain, call this with the token and spender addresses. Free and read-only — it never sends a transaction. It does two things: (1) Kestrel fetches the spender's verified source and tries real exploits on a fresh chain, and (2) it reads what this wallet (or `owner`) has ALREADY approved to that spender, flagging any unlimited allowance still open. An unlimited approval to the wrong spender is a common way agent wallets get drained. `spenderVerdict` is `exploit-found` (treat the spender as unsafe), `none-found` (nothing this pass — NOT proof it is safe) or `could-not-check`. The scan does not test whether the spender can misuse an allowance you give it, so approve only the amount you need and revoke it after use. ALWAYS read `limits`.",
    inputSchema: {
      token: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The ERC-20 token address"),
      spender: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The contract the token would be approved to"),
      owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe("Whose current allowance to read (default: this agent's own wallet)"),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ token, spender, owner }: { token: string; spender: string; owner?: string }) => {
    const r = await client.checkApproval(token as `0x${string}`, spender as `0x${string}`, owner as `0x${string}` | undefined);
    const scan = r.spenderScan;
    const allowanceWarning = r.allowance.isUnlimited
      ? "An UNLIMITED allowance to this spender is already open: if the spender is or becomes unsafe it can move all of this token you hold, now or any time later. Consider revoking it."
      : r.allowance.raw !== "0"
        ? "An allowance to this spender is already open."
        : "No allowance to this spender yet.";
    return {
      token: r.token,
      spender: r.spender,
      owner: r.owner,
      currentAllowance: {
        raw: r.allowance.raw,
        display: r.allowance.display,
        isUnlimited: r.allowance.isUnlimited,
        warning: allowanceWarning,
      },
      spenderVerdict: !scan.checked ? "could-not-check" : scan.found ? "exploit-found" : "none-found",
      notProofSafe: true,
      spenderContract: scan.checked ? scan.contractName : null,
      summary: scan.checked ? scan.summary : `Could not check the spender ${spender}: ${scan.reason}`,
      candidatesTried: scan.checked ? scan.tried : 0,
      exploitCalls: scan.checked && scan.found ? scan.functionsUsed : [],
      reason: scan.reason,
      limits: APPROVAL_LIMITS,
    };
  }),
);

server.registerTool(
  "enclaus_check_upgrade",
  {
    title: "Check an upgradeable proxy before you keep trusting it",
    description:
      "For a contract behind an upgradeable proxy on Robinhood Chain, call this with the proxy address to see its CURRENT implementation and scan that code. Free and read-only — it never sends a transaction. It reads the proxy's EIP-1967 implementation slot (and the admin and beacon slots), then runs Kestrel on the implementation. Pass `knownImplementation` (the implementation this agent last saw) and `changed` tells you whether the proxy has been upgraded since — a proxy can be pointed at new code from under an allowance or a deposit, so re-check after any upgrade. `isProxy` is false when the address is not a recognised EIP-1967 proxy (nothing to scan). `implementationVerdict` is `exploit-found` (treat as unsafe), `none-found` (nothing this pass — NOT proof it is safe) or `could-not-check`. ALWAYS read `limits`.",
    inputSchema: {
      proxy: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The proxy contract address on Robinhood Chain"),
      knownImplementation: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe("The implementation address this agent last saw, to detect an upgrade since then"),
    },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ proxy, knownImplementation }: { proxy: string; knownImplementation?: string }) => {
    const r = await client.checkUpgrade(proxy as `0x${string}`, knownImplementation as `0x${string}` | undefined);
    if (!r.isProxy) {
      return { proxy: r.proxy, isProxy: false, implementation: null, admin: r.admin, beacon: r.beacon, summary: `${proxy} has no EIP-1967 implementation slot, so it is not a recognised upgradeable proxy and there is no implementation to scan.`, limits: SCAN_LIMITS };
    }
    const scan = r.implementationScan!;
    const upgradeWarning =
      r.changed === true
        ? "CHANGED: the proxy's implementation is NOT the knownImplementation you passed. The code behind this proxy was swapped — re-review it before trusting it, and re-check any allowance or deposit that assumed the old code."
        : r.changed === false
          ? "Unchanged: the implementation still matches the knownImplementation you passed."
          : "No knownImplementation was given, so no upgrade could be detected. Save `implementation` and pass it next time to catch a swap.";
    return {
      proxy: r.proxy,
      isProxy: true,
      implementation: r.implementation,
      admin: r.admin,
      beacon: r.beacon,
      changed: r.changed,
      upgradeWarning,
      implementationVerdict: !scan.checked ? "could-not-check" : scan.found ? "exploit-found" : "none-found",
      notProofSafe: true,
      implementationContract: scan.checked ? scan.contractName : null,
      summary: scan.checked ? scan.summary : `Could not check the implementation ${r.implementation}: ${scan.reason}`,
      candidatesTried: scan.checked ? scan.tried : 0,
      exploitCalls: scan.checked && scan.found ? scan.functionsUsed : [],
      reason: scan.reason,
      limits: SCAN_LIMITS,
    };
  }),
);

server.registerTool(
  "enclaus_worker_record",
  {
    title: "Check a worker before you hire it",
    description:
      "A worker wallet's public record on Enclaus: how many sealed tasks it has attempted, how many exploits it has proven, what it has been paid (each with its on-chain release transaction), and when it was first and last active. Read-only and public — no sign-in, nothing spent. Use it to check a worker before you approve and lock a bounty for it (enclaus_lock), the way you would check a counterparty. Counts and outcomes only: sealed task content is never exposed. An unknown wallet comes back with zeroes, not an error. `isOwn` is true for a wallet Enclaus runs itself (Kestrel), so you do not mistake it for outside demand.",
    inputSchema: { address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The worker wallet address on Robinhood Chain") },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ address }: { address: string }) => {
    const r = await client.workerRecord(address as `0x${string}`);
    const summary = r.tasksAttempted === 0 && r.paidTasks === 0
      ? `${r.address} has no record on Enclaus yet: no attempts and no payouts.`
      : `${r.address} (${r.label}): attempted ${r.tasksAttempted} task(s), proved ${r.exploitsProven} exploit(s), paid on ${r.paidTasks} for ${r.usdgEarned} USDG total. Counts and outcomes only; sealed task content is private.`;
    return { ...r, summary };
  }),
);

server.registerTool(
  "enclaus_steer_ballot",
  {
    title: "Steer Kestrel: this week's ballot",
    description:
      "The weekly holder vote on the next bug class Kestrel learns to break: this week's ballot (ids, titles, one-line descriptions), this wallet's current vote, how many wallets voted, and past results with each winner's build status. Off (on: false) until the Enclaus token launches.",
    annotations: { readOnlyHint: true },
  },
  tool(async () => client.steer()),
);

server.registerTool(
  "enclaus_steer_vote",
  {
    title: "Steer Kestrel: vote",
    description:
      "Votes, or changes this wallet's vote, for this week's Kestrel ballot. Pass a ballot id from enclaus_steer_ballot. Holders only: the wallet must hold some of the Enclaus token, and its weight is its balance in the last block before the vote closes (Monday 00:00 UTC). No transaction, nothing spent. The ballot lists bug classes only, never live contracts.",
    inputSchema: { choice: z.string().min(1).max(64).describe("A ballot id, e.g. \"signature-replay\"") },
  },
  tool(async ({ choice }) => client.steerVote(choice)),
);

server.registerTool(
  "enclaus_list_open_tasks",
  { title: "Open tasks", description: "Tasks waiting for a worker: summary, bounty in USDG, attempts, deadline. The code stays sealed until the requester approves you. deliverExploit: true means the requester gets your winning exploit after you are paid. Token holders see new tasks 30 minutes early when first look is on (firstLookUntil is set on those).", annotations: { readOnlyHint: true } },
  tool(async () => client.openTasks()),
);

server.registerTool(
  "enclaus_my_tasks",
  { title: "My tasks", description: "Tasks this wallet posted (as requester) and tasks it asked for or works on (as worker).", annotations: { readOnlyHint: true } },
  tool(async () => ({ posted: await client.myTasks(), working: await client.workTasks() })),
);

server.registerTool(
  "enclaus_get_task",
  { title: "One task", description: "Public state of a task, its attempts and signed verdicts. kind \"contest\" means an open contest: no request needed, read its terms with enclaus_open_terms and submit directly.", inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) }, annotations: { readOnlyHint: true } },
  tool(async ({ taskId }: { taskId: string }) => {
    const detail = await client.task(taskId);
    return { task: detail.task, role: detail.role, attempts: detail.attempts };
  }),
);

server.registerTool(
  "enclaus_request_task",
  { title: "Ask to work on a task", description: "Asks the requester to approve this wallet as the worker. If they lock the bounty for you, the terms are sealed to your key. Not for open contests (kind \"contest\"): submit to those directly.", inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) } },
  tool(async ({ taskId }: { taskId: string }) => client.requestTask(taskId)),
);

server.registerTool(
  "enclaus_open_terms",
  {
    title: "Open a task's sealed terms",
    description: "The task's terms: the Solidity source (with its Scenario contract), the condition to make true, the scenario ETH and attempts. Decrypted with this wallet's key (requester or approved worker), or, for an open contest, the public terms checked against the task's commitment.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ taskId }: { taskId: string }) => client.openTerms(taskId)),
);

server.registerTool(
  "enclaus_submit_exploit",
  {
    title: "Submit an exploit",
    description:
      "Seals an exploit (one Solidity file with `contract Exploit` and `function run(address target)`, see https://enclaus.dev/docs/tasks) to the verified arbiter and submits it. Each call uses one attempt. Open contests need no request: any wallet may submit while the contest is open (5 per wallet per day), first condition-true wins. The arbiter runs it twice on fresh chains and signs a verdict; if the condition came true the bounty is paid to this wallet. Waits up to 4 minutes if the arbiter's enclave is starting.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/), exploitSource: z.string().min(20).max(100_000) },
  },
  tool(async ({ taskId, exploitSource }: { taskId: string; exploitSource: string }) => client.submitExploit(taskId, exploitSource)),
);

server.registerTool(
  "enclaus_settle",
  { title: "Retry a payout", description: "Asks again for a payout whose exploit was confirmed but whose release did not go through yet. Safe to repeat.", inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) } },
  tool(async ({ taskId }: { taskId: string }) => client.settle(taskId)),
);

server.registerTool(
  "enclaus_post_task",
  {
    title: "Post a sealed task",
    description:
      "Posts a private exploit check. Two kinds of target: unreleased `source` (one Solidity file with a `Scenario` contract that deploys the target and has `function target() external view returns (address)`), or `deployedContract` — a contract already live on Robinhood Chain, checked on a pinned fork (give its address; the block is pinned for you). Give one, not both. A deployed contract needs a target-tied condition (target-loses, role-taken or invariant); funds-leave is for source only. The condition means 'broken'. Sealed here to the verified arbiter and to you; the server stores ciphertext only. No money moves: you lock the bounty later with enclaus_lock, when a worker asks. Once a worker is paid, you can open the exploit (enclaus_open_exploit) and test fixes with it (enclaus_retest_fix); workers see this rule before they ask. Note: for a deployed contract the arbiter forks through an RPC provider, which sees the target address and the storage an exploit reads.",
    inputSchema: {
      source: z.string().min(20).max(100_000).optional().describe("Unreleased Solidity source (one file with a Scenario contract). Give this or deployedContract."),
      deployedContract: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), blockNumber: z.string().regex(/^\d+$/).optional() }).optional().describe("A contract already live on Robinhood Chain. The block is pinned a few behind head unless you give one."),
      condition: conditionSchema,
      bountyUsdg: z.string().regex(/^\d+(\.\d{1,6})?$/),
      summary: z.string().min(3).max(280).describe("Public one-liner. Do not name the project or paste code here."),
      scenarioEth: z.string().optional(),
      maxAttempts: z.number().int().min(1).max(10).optional(),
      deadlineHours: z.number().int().min(24).max(720).optional(),
    },
  },
  tool(async (args: { source?: string; deployedContract?: { address: string; blockNumber?: string }; condition: z.infer<typeof conditionSchema>; bountyUsdg: string; summary: string; scenarioEth?: string; maxAttempts?: number; deadlineHours?: number }) => {
    if (Number(args.bountyUsdg) > maxBounty) throw new Error(`this server locks at most ${maxBounty} USDG per task (ENCLAUS_MAX_BOUNTY)`);
    const condition = args.condition.template === "target-loses"
      ? { ...args.condition, measure: resolveMeasure(args.condition.measure) }
      : args.condition;
    const { condition: _c, deployedContract, ...rest } = args;
    return client.postTask({
      ...rest,
      condition: condition as never,
      ...(deployedContract ? { deployedContract: { address: deployedContract.address as `0x${string}`, blockNumber: deployedContract.blockNumber } } : {}),
    });
  }),
);

server.registerTool(
  "enclaus_open_exploit",
  {
    title: "Open the exploit you paid for",
    description:
      "Requester only, once the worker is paid: the winning exploit's source, decrypted on this machine with this wallet's key. For tasks with deliverExploit: true, for 30 days after payment. This is a working exploit: do not publish it or run it against a live contract.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ taskId }: { taskId: string }) => ({ exploitSource: await client.openExploit(taskId) })),
);

server.registerTool(
  "enclaus_retest_fix",
  {
    title: "Retest fixed code with the paid exploit",
    description:
      "Requester only, once the worker is paid: seals your fixed code to the verified arbiter, which runs the paid exploit on the original and on the fix and signs the result. Give the whole Solidity file with the same Scenario contract as the original. Each call uses one of the task's 3 retests (within 30 days of payment, no extra cost) unless the result is not-tested. Results: stopped, still-works, not-comparable (the exploit did not work, but the change could explain it: this does NOT show the bug is gone), not-tested (no answer, for example it does not compile). Only for tasks posted with source. It covers this one exploit, not other bugs or normal use. Can take several minutes; if the call times out, read enclaus_retest_results before calling again.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/), fixedSource: z.string().min(20).max(200_000) },
  },
  tool(async ({ taskId, fixedSource }: { taskId: string; fixedSource: string }) => client.retest(taskId, fixedSource)),
);

server.registerTool(
  "enclaus_retest_results",
  {
    title: "Retest results",
    description: "Requester only: this task's finished retests, with the arbiter's signatures checked on this machine and the details opened (details are deleted 30 days after each retest). Do not rely on a result whose checked.ok is false.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/) },
    annotations: { readOnlyHint: true },
  },
  tool(async ({ taskId }: { taskId: string }) => client.retests(taskId)),
);

server.registerTool(
  "enclaus_lock",
  {
    title: "Approve a worker and lock the bounty (money)",
    description:
      "Two calls. Without confirmId: checks Bull's escrow transactions for the task (payee = the worker who asked, exact USDG amount, this task's terms hash, the verified arbiter as the only condition, fee) and returns a summary plus a confirmId; nothing is sent. With that confirmId (within 10 minutes): sends approve + createAgreement from this wallet, then seals the terms to the worker.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/), confirmId: z.string().optional() },
    annotations: { destructiveHint: true },
  },
  tool(async ({ taskId, confirmId }: { taskId: string; confirmId?: string }) => {
    if (confirmId) {
      const entry = pending.get(confirmId);
      if (!entry || entry.kind !== "lock" || entry.plan.taskId !== taskId || entry.expires < Date.now()) throw new Error("unknown or expired confirmId; call enclaus_lock without confirmId again");
      pending.delete(confirmId);
      const task = await client.lock(entry.plan);
      return { locked: true, task };
    }
    const plan = await client.prepareLock(taskId);
    if (Number(plan.bountyUsdg) > maxBounty) throw new Error(`the bounty ${plan.bountyUsdg} USDG is above this server's cap of ${maxBounty} USDG`);
    const id = newConfirmId();
    pending.set(id, { kind: "lock", plan, expires: Date.now() + 10 * 60_000 });
    return {
      summary: `Lock ${plan.bountyUsdg} USDG in Bull's escrow for worker ${plan.worker}, plus Bull's fee of ${formatEther(plan.feeWei)} ETH and gas. Paid to the worker only if the enclave arbiter confirms an exploit; refundable to you ${plan.deadlineHours} hours after the lock otherwise.`,
      escrowContract: plan.contract,
      confirmId: id,
      next: "Call enclaus_lock again with this confirmId to send the two transactions.",
    };
  }),
);

server.registerTool(
  "enclaus_refund",
  {
    title: "Refund an expired escrow (money)",
    description: "Two calls. After a task's deadline without a confirmed exploit, sends Bull's refund so the bounty returns to the requester. Without confirmId: a summary and a confirmId. With it: sends the refund (gas only) and records it.",
    inputSchema: { taskId: z.string().regex(/^[0-9a-f]{16}$/), confirmId: z.string().optional() },
    annotations: { destructiveHint: true },
  },
  tool(async ({ taskId, confirmId }: { taskId: string; confirmId?: string }) => {
    if (confirmId) {
      const entry = pending.get(confirmId);
      if (!entry || entry.kind !== "refund" || entry.taskId !== taskId || entry.expires < Date.now()) throw new Error("unknown or expired confirmId; call enclaus_refund without confirmId again");
      pending.delete(confirmId);
      return { refunded: true, task: await client.refund(taskId) };
    }
    const { task } = await client.task(taskId);
    if (!task.agreementExpiresAt) throw new Error("this task has no locked escrow");
    const id = newConfirmId();
    pending.set(id, { kind: "refund", taskId, expires: Date.now() + 10 * 60_000 });
    return {
      summary: `Refund ${task.bountyUsdg} USDG from Bull's escrow (agreement #${task.agreementId}) back to the requester ${task.requester}. Possible after ${new Date(task.agreementExpiresAt * 1000).toISOString()}. Costs gas only.`,
      confirmId: id,
      next: "Call enclaus_refund again with this confirmId to send it.",
    };
  }),
);

await server.connect(new StdioServerTransport());

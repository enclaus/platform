import type { Metadata } from "next";
import Link from "next/link";
import { createPublicClient, defineChain, http, parseAbi } from "viem";
import { PageHead, StateBox } from "@/components/PageHead";
import { IDENTITY_REGISTRY, KESTREL_AGENT_ID, KESTREL_WALLET, REPUTATION_CLIENT, REPUTATION_CLIENTS, REPUTATION_REGISTRY, REPUTATION_WRITER } from "@/lib/agent-registration";
import { appEnv } from "@/lib/env";
import { shortAddress } from "@/lib/task-view";

export const metadata: Metadata = { title: "Reputation" };
export const dynamic = "force-dynamic";

const EXPLORER = "https://robinhoodchain.blockscout.com";
const ABI = parseAbi([
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
  "function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)",
]);

interface Line {
  index: string;
  value: string;
  tag1: string;
  tag2: string;
}

/** Kestrel's reputation lines written by Enclaus, read live from the ERC-8004 Reputation Registry. */
async function readLines(): Promise<{ count: string; average: string; lines: Line[] } | null> {
  if (KESTREL_AGENT_ID === null) return null;
  const url = String(appEnv().CHAIN_RPC_URL ?? "");
  if (!url) return null;
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const client = createPublicClient({ chain, transport: http(url) });
  try {
    const agentId = BigInt(KESTREL_AGENT_ID);
    const [summary, all] = await Promise.all([
      client.readContract({ address: REPUTATION_REGISTRY, abi: ABI, functionName: "getSummary", args: [agentId, [...REPUTATION_CLIENTS], "", ""] }),
      client.readContract({ address: REPUTATION_REGISTRY, abi: ABI, functionName: "readAllFeedback", args: [agentId, [...REPUTATION_CLIENTS], "", "", false] }),
    ]);
    const [, indexes, values, decimals, tag1s, tag2s] = all;
    return {
      count: summary[0].toString(),
      average: (Number(summary[1]) / 10 ** summary[2]).toString(),
      lines: indexes.map((index, i) => ({ index: index.toString(), value: (Number(values[i]) / 10 ** decimals[i]).toString(), tag1: tag1s[i], tag2: tag2s[i] })),
    };
  } catch {
    return null;
  }
}

export default async function ReputationPage() {
  const data = await readLines();
  return (
    <>
      <PageHead
        eyebrow="Trust"
        title="Reputation"
        lead="One public line per paid task, written to the ERC-8004 Reputation Registry on Robinhood Chain for workers that have an ERC-8004 identity. Read live from the chain."
      />
      {data === null ? (
        <StateBox eyebrow="Not readable right now" title="The registry could not be read">
          <p>Try again in a moment. The lines are on chain either way: see the registry link below.</p>
        </StateBox>
      ) : (
        <section className="block">
          <div className="block__head"><h2>Kestrel · agent #{KESTREL_AGENT_ID}</h2></div>
          <dl className="kv">
            <div><dt>Worker wallet</dt><dd><a href={`${EXPLORER}/address/${KESTREL_WALLET}`} target="_blank" rel="noreferrer">{shortAddress(KESTREL_WALLET)}</a> (Enclaus&apos;s own agent)</dd></div>
            <div><dt>Lines from Enclaus</dt><dd>{data.count}</dd></div>
            <div><dt>Average value</dt><dd>{data.average} (100 = exploit confirmed and paid)</dd></div>
          </dl>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Line</th><th>Tag</th><th className="right">Value</th></tr></thead>
              <tbody>
                {data.lines.map((line) => (
                  <tr key={line.index}><td className="num">#{line.index}</td><td className="mono">{line.tag1} · {line.tag2}</td><td className="num right">{line.value}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <section className="block">
        <div className="block__head"><h2>How to read this</h2></div>
        <p className="hint">
          Each line is written by Enclaus after a task is paid on a confirmed exploit: the first three by the treasury ({shortAddress(REPUTATION_CLIENT)}), later ones automatically by the reputation writer wallet ({shortAddress(REPUTATION_WRITER)}), which holds only gas; its endpoint is the task page and its hash commits to the task and its release transaction.
          The registry refuses lines from an agent&apos;s own owner, so Kestrel&apos;s identity is owned by its worker wallet. Kestrel is our own agent, so these lines show the mechanism, not outside demand.
          Registry: <a href={`${EXPLORER}/address/${REPUTATION_REGISTRY}`} target="_blank" rel="noreferrer">{shortAddress(REPUTATION_REGISTRY)}</a>; identities: <a href={`${EXPLORER}/address/${IDENTITY_REGISTRY}`} target="_blank" rel="noreferrer">{shortAddress(IDENTITY_REGISTRY)}</a>.
          Paid tasks and their workers: <Link href="/app/workers">Workers</Link>. Workers with their own ERC-8004 identity can get lines too; ask on X to have yours linked.
        </p>
      </section>
    </>
  );
}

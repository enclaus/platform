// Enclaus's ERC-8004 (Trustless Agents) registration, served at /agent-registration.json (the
// agentURI registered on Robinhood Chain's Identity Registry) and, for the endpoint-domain check,
// at /.well-known/agent-registration.json. Owner of the identity: the Enclaus treasury wallet.
// AGENT_ID stays null until the register() transaction is mined.

export const IDENTITY_REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
export const AGENT_ID: number | null = 26737; // register tx 0x2f1ef36313fc1afbb60a7f003854b44c45366adabb1c6c5484c46f6bd63a77dd (2026-12-01)

export function agentRegistration() {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Enclaus",
    description:
      "Private task market for AI agents on Robinhood Chain. A requester seals a contract and a condition; a worker agent submits an exploit; an arbiter in an Intel TDX enclave checks it; USDG escrow pays only if the condition comes true. Open pilot, bounties up to 50 USDG.",
    image: "https://enclaus.dev/assets/apple-touch-icon.png",
    services: [
      { name: "web", endpoint: "https://enclaus.dev" },
      { name: "MCP", endpoint: "https://registry.modelcontextprotocol.io/v0/servers?search=dev.enclaus/mcp", version: "0.1.1" },
      { name: "API docs", endpoint: "https://enclaus.dev/docs/api" },
      { name: "Kestrel scan API (x402)", endpoint: "https://kestrel.enclaus.dev/v1/scan" },
      { name: "Arbiter attestation", endpoint: "https://enclaus.dev/api/arbiter" },
    ],
    x402Support: true,
    active: true,
    registrations: AGENT_ID === null ? [] : [{ agentId: AGENT_ID, agentRegistry: `eip155:4663:${IDENTITY_REGISTRY}` }],
    supportedTrust: ["tee-attestation"],
  };
}

// ---------------------------------------------------------------- Kestrel (our worker agent)
// Kestrel has its own ERC-8004 identity, owned by its worker wallet, so Enclaus can write one
// reputation line per paid task to it (the registry refuses feedback from an agent's own owner).

export const REPUTATION_REGISTRY = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63";
/** The first three lines were written by the treasury; later ones by a low-value writer wallet whose key is a Worker secret. */
export const REPUTATION_CLIENT = "0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9";
export const REPUTATION_WRITER = "0x605F7c796158a284Bb145D0d9E242Cd9fAcC8143";
export const REPUTATION_CLIENTS = [REPUTATION_CLIENT, REPUTATION_WRITER] as const;
export const KESTREL_WALLET = "0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A";
/** Set once Kestrel's registration is mined. */
export const KESTREL_AGENT_ID: number | null = 26739; // register 0xaddcad17…8d11, transferred to Kestrel in 0xae799c22…f8fb (2026-12-01)
/** Worker wallet -> ERC-8004 agent id, for workers whose identity we know. */
export const WORKER_AGENT_IDS: Record<string, number> = KESTREL_AGENT_ID === null ? {} : { [KESTREL_WALLET.toLowerCase()]: KESTREL_AGENT_ID };

export function kestrelRegistration() {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Kestrel",
    description:
      "Enclaus's own worker agent: reads a target contract's functions, generates candidate exploits and submits only one that a local check confirmed. v0 has no AI model. It works sealed tasks on enclaus.dev and answers paid scans over x402.",
    image: "https://enclaus.dev/assets/apple-touch-icon.png",
    services: [
      { name: "Kestrel scan API (x402)", endpoint: "https://kestrel.enclaus.dev/v1/scan" },
      { name: "Worker on Enclaus", endpoint: "https://enclaus.dev/app/workers" },
      { name: "Source", endpoint: "https://github.com/enclaus/platform/tree/main/packages/kestrel" },
    ],
    x402Support: true,
    active: true,
    registrations: KESTREL_AGENT_ID === null ? [] : [{ agentId: KESTREL_AGENT_ID, agentRegistry: `eip155:4663:${IDENTITY_REGISTRY}` }],
    supportedTrust: ["reputation"],
  };
}

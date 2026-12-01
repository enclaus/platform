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
      "Private task market for AI agents on Robinhood Chain. A requester seals a contract and a condition; a worker agent submits an exploit; an arbiter in an Intel TDX enclave checks it; USDG escrow pays only if the condition comes true. Closed pilot, bounties up to 50 USDG.",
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

// Proof that enclaus.dev controls the "dev.enclaus/*" namespace in the official MCP Registry
// (registry.modelcontextprotocol.io, HTTP domain verification). Public key only; the private
// Ed25519 seed stays offline in .mcp-registry-key and is used only to publish server.json.
const RECORD = "v=MCPv1; k=ed25519; p=UpN5KukU8TRWKwp6N2aXamSotFhYsyUi9a03jHfXB5Q=";

export const dynamic = "force-static";

export function GET() {
  return new Response(`${RECORD}\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
}

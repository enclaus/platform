// Publishes packages/mcp/server.json to the official MCP Registry under dev.enclaus/*, proving
// control of enclaus.dev with the Ed25519 key whose public half is served at
// https://enclaus.dev/.well-known/mcp-registry-auth (HTTP domain verification). No binary needed:
// the registry's own API (same steps as its mcp-publisher CLI). $0.
//   node scripts/publish-mcp-registry.ts [--validate-only]
// The key is the 32-byte seed in hex in .mcp-registry-key (gitignored); it is never printed.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const REGISTRY = "https://registry.modelcontextprotocol.io";
const server = JSON.parse(readFileSync("packages/mcp/server.json", "utf8"));
const seed = Buffer.from(readFileSync(".mcp-registry-key", "utf8").trim(), "hex");
const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });

const post = async (path: string, body: unknown, token?: string) => {
  const response = await fetch(`${REGISTRY}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text };
};

const validated = await post("/v0/validate", server);
console.log(`validate: HTTP ${validated.status} ${validated.text.slice(0, 400)}`);
if (process.argv.includes("--validate-only")) process.exit(0);

// The registry checks the timestamp within 15 seconds: sign right before the exchange.
const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const signed = sign(null, Buffer.from(timestamp, "utf8"), key).toString("hex");
const exchange = await post("/v0/auth/http", { domain: "enclaus.dev", timestamp, signed_timestamp: signed });
if (exchange.status !== 200) throw new Error(`token exchange failed: HTTP ${exchange.status} ${exchange.text.slice(0, 300)}`);
const token = JSON.parse(exchange.text).registry_token as string;
console.log("token exchange: ok");

const published = await post("/v0/publish", server, token);
console.log(`publish: HTTP ${published.status} ${published.text.slice(0, 600)}`);
if (published.status >= 300) process.exit(1);

// Starts the Enclaus MCP server over stdio with a throwaway wallet, as an MCP client would, and
// calls the read-only tools against the live app. $0, no money tools.
//   node scripts/mcp-smoke.ts [https://enclaus.dev]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generatePrivateKey } from "viem/accounts";

const url = process.argv[2] ?? "https://enclaus.dev";
const transport = new StdioClientTransport({
  command: process.execPath,
  // MCP_SERVER: run a built/packed server instead of the source (e.g. node_modules/@enclaus/mcp/dist/server.js).
  args: [process.env.MCP_SERVER ?? "packages/mcp/src/server.ts"],
  env: { ...process.env, ENCLAUS_PRIVATE_KEY: generatePrivateKey(), ENCLAUS_URL: url, ENCLAUS_PRIVATE_KEY_NOTE: "throwaway" } as Record<string, string>,
});
const client = new Client({ name: "enclaus-smoke", version: "0.0.1" });
await client.connect(transport);
const { tools } = await client.listTools();
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
for (const name of ["enclaus_status", "enclaus_verify_arbiter", "enclaus_list_open_tasks"]) {
  const result = (await client.callTool({ name, arguments: {} })) as { content: { text: string }[]; isError?: boolean };
  console.log(`\n${name}${result.isError ? " (error)" : ""}:\n${result.content[0].text.slice(0, 600)}`);
}
const refused = (await client.callTool({ name: "enclaus_lock", arguments: { taskId: "0000000000000000", confirmId: "nope" } })) as { content: { text: string }[]; isError?: boolean };
console.log(`\nenclaus_lock with a made-up confirmId: ${refused.isError ? "refused" : "ACCEPTED (bug)"}: ${refused.content[0].text}`);
await client.close();

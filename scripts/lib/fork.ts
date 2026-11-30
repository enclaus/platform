// A local copy of Robinhood Chain (anvil fork) behind a counting RPC proxy with a hard cap.
// The upstream RPC key is pay-as-you-go: it is read from a file at run time and never printed.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface Fork {
  url: string;
  block: bigint;
  /** Upstream requests used so far. */
  used: () => number;
  stop: () => void;
}

export async function startFork(options: { cap: number; port?: number; rpcFile?: string; blockFile: URL }): Promise<Fork> {
  // The upstream RPC: FORK_RPC_URL, or RPC_URL inside the file named by ENCLAUS_FORK_RPC_FILE.
  const rpcFile = options.rpcFile ?? process.env.ENCLAUS_FORK_RPC_FILE;
  const upstream = process.env.FORK_RPC_URL ?? (rpcFile ? readFileSync(rpcFile, "utf8").match(/^RPC_URL\s*=\s*"?([^"\r\n]+)/m)?.[1] : undefined);
  if (!upstream) throw new Error("Set FORK_RPC_URL, or ENCLAUS_FORK_RPC_FILE to a file containing RPC_URL=...");

  let used = 0;
  const proxy: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    let calls = 1;
    try {
      const parsed = JSON.parse(body);
      calls = Array.isArray(parsed) ? parsed.length : 1;
    } catch {}
    if (used + calls > options.cap) {
      res.writeHead(429, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: `enclaus cap of ${options.cap} requests reached` } }));
    }
    used += calls;
    try {
      const reply = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(await reply.text());
    } catch {
      res.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  let block: bigint;
  if (existsSync(options.blockFile)) {
    block = BigInt(readFileSync(options.blockFile, "utf8").trim());
  } else {
    const reply = await (await fetch(proxyUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) })).json();
    block = BigInt(reply.result) - 10n;
    writeFileSync(options.blockFile, block.toString());
  }

  const port = options.port ?? 18545;
  const anvil: ChildProcess = spawn("anvil", ["--fork-url", proxyUrl, "--fork-block-number", block.toString(), "--port", String(port), "--chain-id", "4663", "--silent", "--no-rate-limit"], { stdio: "ignore", windowsHide: true });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      break;
    } catch {
      if (i > 200) throw new Error("anvil did not start");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return {
    url,
    block,
    used: () => used,
    stop: () => {
      anvil.kill();
      proxy.close();
    },
  };
}

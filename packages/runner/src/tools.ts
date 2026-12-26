// Thin wrappers around the Foundry binaries (forge, anvil): spawn with a timeout, wait for a
// local chain to answer, and always clean up. No shell is involved, so no argument can be
// interpreted as a command.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

// Environment variables a Foundry binary needs: where to find programs, the home folder (solc
// versions live in ~/.svm) and temp folders, plus the Windows equivalents. Nothing else is passed on:
// the services that run these tools keep secrets in their environment (RPC URLs with keys, API keys),
// and a child that inherited them could expose them through /proc/self/environ to crafted sources.
const PASSED_ENV = ["PATH", "Path", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SystemRoot", "SYSTEMROOT", "windir", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "ComSpec"];

/** The minimal environment for forge and anvil (see PASSED_ENV); FOUNDRY_* settings pass too. */
export function toolEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && (PASSED_ENV.includes(name) || name.startsWith("FOUNDRY_"))) env[name] = value;
  }
  return env as NodeJS.ProcessEnv; // Next.js types make NODE_ENV required; a tool needs none of it
}

export function runCommand(command: string, args: string[], options: { cwd: string; timeoutMs: number }): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: toolEnv(), windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Asks the OS for a free local port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

export interface LocalChain {
  url: string;
  stop(): Promise<void>;
}

export interface ChainOptions {
  chainId: number;
  /** Fixed genesis timestamp so two runs of a fresh chain see the same block times. */
  timestamp: number;
  fork?: { rpcUrl: string; blockNumber: bigint };
  startTimeoutMs?: number;
  /**
   * Scans only: lift the 24 KB contract and 48 KB initcode limits. A scan builds without the optimizer,
   * so a large live contract (a router, EntryPoint, a position manager) that fits on chain as deployed
   * (optimized) is too big here and its Scenario reverts. Lifting the limit changes nothing else a
   * contract can do. The arbiter never sets it.
   */
  noCodeSizeLimit?: boolean;
}

/** Starts a throwaway anvil chain on a free port and waits until it answers. */
export async function startChain(options: ChainOptions): Promise<LocalChain> {
  const port = await freePort();
  const args = [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--chain-id", String(options.chainId),
    "--accounts", "2",
    "--balance", "1000",
    "--gas-limit", "30000000",
    "--silent",
  ];
  if (options.noCodeSizeLimit) args.push("--disable-code-size-limit");
  if (options.fork) {
    args.push("--fork-url", options.fork.rpcUrl, "--fork-block-number", options.fork.blockNumber.toString());
  } else {
    args.push("--timestamp", String(options.timestamp));
  }
  const child: ChildProcess = spawn("anvil", args, { env: toolEnv(), windowsHide: true, stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("close", () => resolve());
      child.kill();
    });

  const deadline = Date.now() + (options.startTimeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`anvil exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (response.ok) return { url, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await stop();
  throw new Error("anvil did not start in time");
}

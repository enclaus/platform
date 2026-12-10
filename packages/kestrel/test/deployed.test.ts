// surfaceByAddress: reads a deployed contract's verified ABI (Blockscout) into an attack surface.
import { describe, expect, it } from "vitest";
import { DeployedLookupError, surfaceByAddress } from "../src/deployed.ts";

const ADDR = "0x00000000000000000000000000000000000000Cc";
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("surfaceByAddress", () => {
  it("builds the surface from the ABI's callable functions, skipping views and unsupported inputs", async () => {
    const abi = [
      { type: "function", name: "drain", stateMutability: "nonpayable", inputs: [{ type: "address" }], outputs: [] },
      { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
      { type: "function", name: "batch", stateMutability: "nonpayable", inputs: [{ type: "uint256[]" }], outputs: [] },
    ];
    const { surface, name } = await surfaceByAddress(ADDR, { blockscoutKey: "k", fetchImpl: async () => ok({ name: "Vault", language: "solidity", abi }) });
    expect(name).toBe("Vault");
    expect(surface.map((f) => f.signature)).toEqual(["drain(address)"]);
  });

  it("needs a key, and reports unverified or non-Solidity contracts clearly", async () => {
    await expect(surfaceByAddress(ADDR, { blockscoutKey: "", fetchImpl: async () => ok({}) })).rejects.toThrow(/Blockscout API key/);
    await expect(surfaceByAddress(ADDR, { blockscoutKey: "k", fetchImpl: async () => ok({}, 404) })).rejects.toThrow(/not a verified contract/);
    await expect(surfaceByAddress(ADDR, { blockscoutKey: "k", fetchImpl: async () => ok({ language: "vyper", abi: [{}] }) })).rejects.toThrow(/not a Solidity/);
    await expect(surfaceByAddress(ADDR, { blockscoutKey: "k", fetchImpl: async () => ok({ language: "solidity", abi: [] }) })).rejects.toThrow(/no verified ABI/);
    expect(DeployedLookupError).toBeTruthy();
  });
});

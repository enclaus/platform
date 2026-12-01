// Sign-in with a smart-contract wallet (ERC-1271), on a local anvil chain: a minimal wallet
// contract whose owner key signs; the server's on-chain check must accept it, and refuse a
// signature from anyone else. Needs forge and anvil (like the runner tests).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, createPublicClient, createWalletClient, defineChain, getAddress, hashMessage, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { compile, removeWorkdir } from "../../packages/runner/src/compile.ts";
import { startChain } from "../../packages/runner/src/tools.ts";
import { AuthError, signInMessage, verifySignIn } from "../lib/auth.ts";

// The runner's compile() returns the artifact of the contract named Exploit; here it is a smart wallet.
const WALLET_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Exploit {
    address public immutable owner;
    constructor(address owner_) { owner = owner_; }
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (signature.length != 65) return 0xffffffff;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        return ecrecover(hash, v, r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}`;

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const domain = "enclaus.dev";
let walletAddress: Address;
let checker: ReturnType<typeof createPublicClient>;
let stop: () => Promise<void>;

beforeAll(async () => {
  const chain = await startChain({ chainId: 4663, timestamp: Math.floor(Date.now() / 1000) });
  stop = chain.stop;
  const local = defineChain({ id: 4663, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [chain.url] } } });
  checker = createPublicClient({ chain: local, transport: http(chain.url) });
  const built = await compile(undefined, WALLET_SOURCE);
  if (!built.ok) throw new Error(built.message);
  await removeWorkdir(built.workdir);
  // anvil's first dev account pays for the deployment.
  const deployer = createWalletClient({ chain: local, transport: http(chain.url), account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80") });
  const hash = await deployer.deployContract({ abi: built.exploit.abi, bytecode: built.exploit.bytecode, args: [owner.address] });
  walletAddress = getAddress((await checker.waitForTransactionReceipt({ hash })).contractAddress!);
}, 120_000);
afterAll(() => stop?.());

const make = () => signInMessage({ address: walletAddress, domain, uri: `https://${domain}/app`, nonce: "abc123def456", issuedAt: new Date() });

describe("sign-in with a smart-contract wallet", () => {
  it("is accepted through the on-chain check (ERC-1271)", async () => {
    const message = make();
    const signature = await owner.sign({ hash: hashMessage(message) });
    expect(await verifySignIn({ message, signature, expectedNonce: "abc123def456", domain, now: new Date(), chain: checker })).toBe(walletAddress);
  });

  it("is refused without the chain check, and with a stranger's signature", async () => {
    const message = make();
    const signature = await owner.sign({ hash: hashMessage(message) });
    await expect(verifySignIn({ message, signature, expectedNonce: "abc123def456", domain, now: new Date() })).rejects.toThrow(AuthError);
    const forged = await stranger.sign({ hash: hashMessage(message) });
    await expect(verifySignIn({ message, signature: forged, expectedNonce: "abc123def456", domain, now: new Date(), chain: checker })).rejects.toThrow(/does not match/);
  });
});

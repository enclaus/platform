// A scan must not call a correct contract broken just because paying got the caller something (found 2026-12-07: a
// correct ETH bank with a balanceOf view was reported as exploited, because depositing raises your own balanceOf).
// Real compiles and real Kestrel searches on local chains (needs forge + anvil), searched the way the service does it.
import { describe, expect, it } from "vitest";
import { paymentCouldExplain, searchExploit } from "@enclaus/kestrel";
import { prepareScan } from "../src/prepare.ts";

async function scan(source: string) {
  const prepared = await prepareScan({ source });
  const result = await searchExploit({ source: prepared.source, scenarioEth: prepared.scenarioEth, condition: prepared.conditions[0], conditions: prepared.conditions, guessed: prepared.guessed, maxCandidates: 40 });
  return { prepared, result };
}

const HEAD = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\n";

const SAFE_BANK = `${HEAD}
contract SafeBank {
    mapping(address => uint256) private balances;
    function deposit() external payable { balances[msg.sender] += msg.value; }
    function balanceOf(address who) external view returns (uint256) { return balances[who]; }
    function withdraw(uint256 amount) external {
        balances[msg.sender] -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok);
    }
}`;

const FAIR_AUCTION = `${HEAD}
contract Auction {
    address public highestBidder;
    uint256 public highestBid;
    mapping(address => uint256) public refunds;
    function bid() external payable {
        require(msg.value > highestBid, "too low");
        refunds[highestBidder] += highestBid;
        highestBidder = msg.sender;
        highestBid = msg.value;
    }
    function claimRefund() external {
        uint256 amount = refunds[msg.sender];
        refunds[msg.sender] = 0;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok);
    }
}`;

const OPEN_MINT = `${HEAD}
contract Coin {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
}`;

describe("paymentCouldExplain", () => {
  it("covers token balances and ordinary role names, not ETH or privileged roles", () => {
    expect(paymentCouldExplain({ template: "funds-leave", asset: { kind: "erc20" } })).toBe(true);
    expect(paymentCouldExplain({ template: "funds-leave", asset: { kind: "eth" } })).toBe(false);
    for (const getter of ["highestBidder()", "king()", "winner()", "lastDepositor()"]) {
      expect(paymentCouldExplain({ template: "role-taken", getter }), getter).toBe(true);
    }
    for (const getter of ["owner()", "admin()", "governor()", "minter()", "pendingOwner()"]) {
      expect(paymentCouldExplain({ template: "role-taken", getter }), getter).toBe(false);
    }
  });
});

describe("scan false positives", () => {
  it("does not report a correct bank as broken because a deposit raises balanceOf", async () => {
    const { prepared, result } = await scan(SAFE_BANK);
    expect(prepared.conditions.some((c) => c.template === "funds-leave" && c.asset.kind === "erc20")).toBe(true);
    expect(result.found).toBe(false);
    expect(result.tried).toBeGreaterThan(0);
  }, 240_000);

  it("does not report a fair auction as broken because bidding makes you highestBidder", async () => {
    const { result } = await scan(FAIR_AUCTION);
    expect(result.found).toBe(false);
  }, 240_000);

  it("still finds an open mint, with an exploit that pays nothing", async () => {
    const { result } = await scan(OPEN_MINT);
    expect(result.found).toBe(true);
    expect(result.profile).toContain("value=none");
  }, 120_000);

  it("keeps a condition the caller asked for exactly as asked", async () => {
    const condition = { template: "funds-leave", asset: { kind: "erc20" } } as const;
    const prepared = await prepareScan({ source: SAFE_BANK, condition });
    expect(prepared.guessed?.map((c) => JSON.stringify(c))).not.toContain(JSON.stringify(condition));
  }, 120_000);
});

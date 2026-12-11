// The forgiving preparation, on the kinds of input that failed OffRouter Studio's evaluation:
// plain contracts without a Scenario, no ETH, and a missing or wrong condition. Real compiles and
// real Kestrel searches on local chains (needs forge + anvil), so these take a few seconds each.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { searchExploit } from "@enclaus/kestrel";
import { helperFor, likelyConditions, pickTarget, prepareScan, scenarioFor, solidityDialect } from "../src/prepare.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** A fixture's contracts without its Scenario, as a judge would write them. */
const plain = (file: string) => readFileSync(path.join(ROOT, file), "utf8").replace(/\ncontract Scenario[\s\S]*$/, "\n");

async function scan(source: string, condition: unknown = null, scenarioEth?: string) {
  const prepared = await prepareScan({ source, scenarioEth, condition: condition as never });
  const result = await searchExploit({ source: prepared.source, scenarioEth: prepared.scenarioEth, condition: prepared.conditions[0], conditions: prepared.conditions, maxCandidates: 40, guessed: prepared.guessed });
  return { prepared, result };
}

describe("prepareScan", () => {
  it("wraps a plain owner contract and finds the takeover without being told the condition", async () => {
    const { prepared, result } = await scan(plain("fixtures/unprotected-init/Vulnerable.sol"));
    expect(prepared.notes.join(" ")).toMatch(/no Scenario/);
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "role-taken", getter: "owner()" });
  }, 120_000);

  it("funds a plain vault with ETH when none was given, and finds the drain", async () => {
    const { prepared, result } = await scan(plain("fixtures/reentrancy/Vulnerable.sol"), { template: "funds-leave", asset: { kind: "eth" } }, "0");
    expect(prepared.scenarioEth).toBe("10");
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "eth" } });
  }, 120_000);

  it("finds the token mint even when the caller asked about ETH", async () => {
    const { result } = await scan(plain("fixtures-heldout/open-mint/Vulnerable.sol"), { template: "funds-leave", asset: { kind: "eth" } });
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "erc20" } });
  }, 120_000);

  it("keeps a source that already has a Scenario as it is", async () => {
    const source = readFileSync(path.join(ROOT, "fixtures/unprotected-init/Vulnerable.sol"), "utf8");
    const { prepared } = await scan(source);
    expect(prepared.source).toBe(source);
  }, 120_000);

  // OffRouter Studio evaluation 2: the agent wrote its own Scenario without `payable`, and sending it
  // the scenario's ETH reverted the deployment before Kestrel could try anything.
  it("wraps a caller's Scenario that cannot take ETH, funds its target and finds the drain", async () => {
    const callerScenario = `${plain("fixtures/reentrancy/Vulnerable.sol")}
contract Scenario {
    Vault private vault;
    constructor() { vault = new Vault(); }
    function target() external view returns (address) { return address(vault); }
}
`;
    const { prepared, result } = await scan(callerScenario, { template: "funds-leave", asset: { kind: "eth" } });
    expect(prepared.source).toContain("contract CallerScenario");
    expect(prepared.notes.join(" ")).toMatch(/does not take ETH/);
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "eth" } });
  }, 120_000);

  // OffRouter Studio probe (2026-12-02, twice): transferFrom without an allowance check. The tokens
  // sit with the deployer (our Scenario), so only a call naming the deployer as `from` drains them.
  it("finds transferFrom without an allowance check, spending the deployer's balance", async () => {
    const source = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract GiftToken {
    mapping(address => uint256) public balanceOf;
    uint256 public totalSupply;
    constructor() { balanceOf[msg.sender] = 1000 ether; totalSupply = 1000 ether; }
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, 'balance'); balanceOf[msg.sender] -= amount; balanceOf[to] += amount; return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, 'balance'); balanceOf[from] -= amount; balanceOf[to] += amount; return true;
    }
}
`;
    const { result } = await scan(source);
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "erc20" } });
  }, 180_000);

  it("does not claim a break on a fixed contract", async () => {
    const { result } = await scan(plain("fixtures/unprotected-init/Safe.sol"));
    expect(result.found).toBe(false);
  }, 180_000);
});

describe("helpers", () => {
  const contract = (name: string, fns: number, extra: Record<string, unknown> = {}) => ({
    name,
    abi: Array.from({ length: fns }, (_, i) => ({ type: "function", name: `f${i}`, stateMutability: "nonpayable", inputs: [], outputs: [] })),
    deployable: true,
    constructorInputs: [],
    constructorPayable: false,
    ...extra,
  });

  it("picks the deployable contract with the most state-changing functions", () => {
    expect(pickTarget([contract("A", 1), contract("B", 3), contract("I", 5, { deployable: false })]).name).toBe("B");
  });

  it("writes a Scenario that deploys the target with filled constructor arguments", () => {
    const source = scenarioFor({ ...contract("Bank", 1), constructorInputs: [{ name: "owner", type: "address" }, { name: "cap", type: "uint256" }] });
    expect(source).toContain("contract Scenario");
    expect(source).toContain("new Bank(address(this), uint256(1000000 ether))");
    expect(source).toContain("function target() external view returns (address)");
  });

  it("fills a struct constructor argument made of simple values, as Pons launcher tokens take their socials", () => {
    const socials = { name: "socials_", type: "tuple", internalType: "struct Launch.Socials", components: [{ name: "twitter", type: "string", internalType: "string" }, { name: "website", type: "string", internalType: "string" }] };
    const launch = { ...contract("Launch", 1), constructorInputs: [{ name: "name_", type: "string" }, socials, { name: "curve_", type: "address" }] };
    expect(pickTarget([launch]).name).toBe("Launch");
    expect(scenarioFor(launch)).toContain('new Launch("Enclaus scan 0", Launch.Socials("Enclaus scan 10", "Enclaus scan 11"), address(this))');
    // An array of structs is still not filled.
    const list = { ...contract("List", 1), constructorInputs: [{ ...socials, type: "tuple[]", internalType: "struct Launch.Socials[]" }] };
    expect(() => pickTarget([list])).toThrow(/no contract in the source can be deployed/);
  });

  it("lists the caller's condition first, then ETH, the own token and role getters", () => {
    const abi = [
      { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
      { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
      { type: "function", name: "token", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
    ];
    const list = likelyConditions({ template: "role-taken", getter: "owner()" }, [{ ...contract("T", 0), abi }]);
    expect(list).toEqual([
      { template: "role-taken", getter: "owner()" },
      { template: "funds-leave", asset: { kind: "eth" } },
      { template: "funds-leave", asset: { kind: "erc20" } },
      { template: "funds-leave", asset: { kind: "erc20", getter: "token()" } },
    ]);
  });

  it("does not make a role out of a constant address (a pure getter) or a native-token placeholder", () => {
    const abi = [
      { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }, // a real, mutable role
      { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }, // a real role
      { type: "function", name: "ETH", stateMutability: "pure", inputs: [], outputs: [{ type: "address" }] }, // a constant sentinel, not a role
      { type: "function", name: "WETH", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }, // placeholder name, skip even as a view
    ];
    const roles = likelyConditions(null, [{ ...contract("T", 0), abi }]).filter((c) => c.template === "role-taken").map((c) => (c as { getter: string }).getter);
    expect(roles).toEqual(["owner()", "factory()"]);
    expect(roles).not.toContain("ETH()");
    expect(roles).not.toContain("WETH()");
  });
});

describe("fallbacks for a caller's Scenario", () => {
  it("offers its own setup when the caller's payable Scenario might revert", async () => {
    const source = `pragma solidity 0.8.24;
contract Vault { mapping(address => uint256) public balance; function deposit() external payable { balance[msg.sender] += msg.value; } }
contract Scenario { address public target; constructor() payable { require(msg.value == 1 ether, "picky"); target = address(new Vault()); } }`;
    const prepared = await prepareScan({ source });
    expect(prepared.fallbacks).toHaveLength(2);
    const last = prepared.fallbacks!.at(-1)!;
    expect(last.source).toContain("contract CallerScenario");
    expect(last.source).toMatch(/contract Scenario \{[\s\S]*new Vault\(\)/);
    expect(last.notes[0]).toContain("deployed Vault itself");
  }, 60_000);
});

describe("summary on a real scan", () => {
  it("names the functions a real Kestrel exploit calls", async () => {
    const { createScanService } = await import("../src/service.ts");
    expect(createScanService).toBeTypeOf("function");
    const source = `pragma solidity 0.8.24;
contract Treasury { address public owner; function initialize(address o) external { owner = o; } function sweep() external { require(msg.sender == owner); payable(owner).transfer(address(this).balance); } receive() external payable {} }`;
    const prepared = await prepareScan({ source, condition: { template: "role-taken", getter: "owner()" } });
    const result = await searchExploit({ source: prepared.source, scenarioEth: prepared.scenarioEth, condition: prepared.conditions[0], conditions: prepared.conditions, maxCandidates: 40, guessed: prepared.guessed });
    expect(result.found).toBe(true);
    expect(result.surface.filter((fn) => result.exploitSource!.includes(`"${fn.signature}"`)).map((fn) => fn.signature)).toContain("initialize(address)");
  }, 120_000);
});

describe("source mangled on the way (2026-12-02 Studio evaluation)", () => {
  const files = [
    ...["reentrancy", "unprotected-init", "missing-access", "bonus-drain", "old-underflow"].map((c) => `fixtures/${c}/Vulnerable.sol`),
    ...["open-mint", "delegate-pwn", "donation-reentrancy", "fallback-owner", "tx-origin-auth", "typo-constructor", "unchecked-bank"].map((c) => `fixtures-heldout/${c}/Vulnerable.sol`),
  ];
  const mangle = {
    "line breaks removed": (s: string) => s.replace(/\r?\n/g, ""),
    "line breaks as spaces": (s: string) => s.replace(/\r?\n/g, " "),
    'literal "\n"': (s: string) => s.replace(/\r?\n/g, "\n"),
    "markdown fences": (s: string) => "```solidity\n" + s + "\n```",
  };
  for (const [how, fn] of Object.entries(mangle)) {
    it(`compiles every fixture again: ${how}`, async () => {
      for (const file of files) {
        const original = readFileSync(path.join(ROOT, file), "utf8");
        const prepared = await prepareScan({ source: fn(original) }).catch((error: Error) => {
          throw new Error(`${file}: ${error.message.slice(0, 200)}`);
        });
        expect(prepared.source.length).toBeGreaterThan(0);
      }
    }, 600_000);
  }

  it("still finds the Studio examples when their line breaks were removed", async () => {
    for (const file of ["fixtures/reentrancy/Vulnerable.sol", "fixtures/unprotected-init/Vulnerable.sol", "fixtures-heldout/open-mint/Vulnerable.sol"]) {
      const flat = plain(file).replace(/\r?\n/g, "");
      const prepared = await prepareScan({ source: flat });
      expect(prepared.notes.join(" ")).toContain("line breaks were lost");
      const result = await searchExploit({ source: prepared.source, scenarioEth: prepared.scenarioEth, condition: prepared.conditions[0], conditions: prepared.conditions, maxCandidates: 40, guessed: prepared.guessed });
      expect(result.found, file).toBe(true);
    }
  }, 600_000);
});

// Old contracts (2026-12-08): the automatic setup wrote 0.6+ syntax, so every 0.4 contract failed to compile.
const OLD_BANK = `pragma solidity ^0.4.19;
contract OldBank {
    mapping(address => uint256) public balances;
    function Deposit() public payable { balances[msg.sender] += msg.value; }
    function CashOut(uint256 amount) public {
        if (amount <= balances[msg.sender]) {
            if (msg.sender.call.value(amount)()) { balances[msg.sender] -= amount; }
        }
    }
    function() public payable {}
}
`;

describe("old Solidity", () => {
  it("reads the compiler a pragma leads to", () => {
    expect(solidityDialect("pragma solidity ^0.4.19;")).toBe("0.4");
    expect(solidityDialect("pragma solidity 0.4.25;")).toBe("0.4");
    expect(solidityDialect("pragma solidity ^0.5.0;")).toBe("0.5");
    expect(solidityDialect("pragma solidity >=0.4.22 <0.6.0;")).toBe("0.5");
    expect(solidityDialect("pragma solidity >=0.4.22 <0.5.0;")).toBe("0.4");
    expect(solidityDialect("pragma solidity >=0.4.22 <0.9.0;")).toBe("modern");
    expect(solidityDialect("pragma solidity >=0.4.22;")).toBe("modern");
    expect(solidityDialect("pragma solidity ^0.8.24;")).toBe("modern");
    expect(solidityDialect("contract A {}")).toBe("modern");
  });

  it("writes 0.4 setup syntax", () => {
    const source = scenarioFor({ name: "Bank", abi: [], deployable: true, constructorInputs: [], constructorPayable: true }, undefined, "0.4");
    expect(source).toContain("constructor() public payable {");
    expect(source).toContain("new Bank.value(msg.value)()");
    expect(source).not.toContain("{value:");
  });

  it("sets up a 0.4 bank on its own and finds the reentrancy", async () => {
    const { result } = await scan(OLD_BANK);
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "eth" } });
  }, 120_000);
});

// Helper contracts (2026-12-08): old banks take their Log as a plain address. With the Scenario's own
// address there, every Deposit reverted and nothing could be tested.
const LOGGED_BANK = `pragma solidity ^0.4.19;
contract LoggedBank {
    mapping(address => uint256) public balances;
    Log TransferLog;
    function LoggedBank(address _lib) public { TransferLog = Log(_lib); }
    function Deposit() public payable { balances[msg.sender] += msg.value; TransferLog.AddMessage(msg.sender, msg.value, "Deposit"); }
    function CashOut(uint256 amount) public {
        if (amount <= balances[msg.sender]) {
            if (msg.sender.call.value(amount)()) { balances[msg.sender] -= amount; TransferLog.AddMessage(msg.sender, amount, "CashOut"); }
        }
    }
    function() public payable {}
}
contract Log {
    struct Message { address Sender; string Data; uint Val; uint Time; }
    Message[] public History;
    function AddMessage(address _adr, uint _val, string _data) public { History.push(Message(_adr, _data, _val, now)); }
}
`;

describe("helper contracts", () => {
  const helper = (name: string) => ({ name, abi: [], deployable: true, constructorInputs: [], constructorPayable: false });

  it("matches an address input or setter to a helper by name", () => {
    const helpers = [helper("Log"), helper("LogFile")];
    expect(helperFor("_log", helpers, true)?.name).toBe("Log");
    expect(helperFor("SetLogFile", helpers, false)?.name).toBe("LogFile");
  });

  it("uses the only helper for an unnamed input, never for an owner or a token", () => {
    expect(helperFor("_lib", [helper("Log")], true)?.name).toBe("Log");
    expect(helperFor("_owner", [helper("Log")], true)).toBeUndefined();
    expect(helperFor("_token", [helper("Log")], true)).toBeUndefined();
    expect(helperFor("setAdmin", [helper("Log")], false)).toBeUndefined();
  });

  it("deploys the Log a 0.4 bank needs and finds the reentrancy", async () => {
    const { prepared, result } = await scan(LOGGED_BANK);
    expect(prepared.source).toMatch(/Log h0 = new Log\(\);\s+LoggedBank c0 = new LoggedBank\(address\(h0\)\);/);
    expect(result.found).toBe(true);
    expect(result.condition).toEqual({ template: "funds-leave", asset: { kind: "eth" } });
  }, 120_000);
});

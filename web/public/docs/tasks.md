# Writing a task

> The Scenario contract, the four condition templates, source or a deployed contract, how the arbiter runs a check, and retesting a fix.

A task is one Solidity file and one condition. The worker's job is to make the condition true. The arbiter decides, with no human judgement involved.

## The Scenario contract

Your file must contain a contract named `Scenario`. The arbiter deploys it on a fresh chain, sending it the ETH you set in the form. Its constructor sets up the system the way it looks in real life: deploy your contracts, add other users' deposits, grant roles. Then `target()` tells the arbiter which contract to attack.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw() external {
        uint256 amount = balanceOf[msg.sender];
        require(amount > 0, "nothing to withdraw");
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
        balanceOf[msg.sender] = 0;
    }
}

contract Scenario {
    Vault public immutable vault;

    constructor() payable {
        vault = new Vault();
        vault.deposit{value: msg.value}(); // other users' deposits
    }

    function target() external view returns (address) {
        return address(vault);
    }
}
```

Compiler versions: Solidity 0.8.24 and 0.7.6 are available to the arbiter. Use one of them in your `pragma`.

## Condition templates

You pick one template. Views are functions on the target with no arguments, written like `owner()`.

### Funds leave

The attacker ends with more of an asset than it started with.

| Asset | Measured as |
|---|---|
| ETH | The attacker's ETH balance |
| ERC-20 at an address | `balanceOf(attacker)` on that token |
| ERC-20 from a getter | The token address returned by a view on the target, for example `token()` |
| The target itself | The target is a token: `balanceOf(attacker)` on it |

> **Note** With a token, the check sees that the attacker's balance went up, not how. More tokens count only if the attacker also ends with at least the ETH it started with, so buying the token or depositing ETH for it does not count. If your `Scenario` lets anyone claim the token for free (a faucet or an open mint you meant to have), a worker can still be paid without finding a bug. In that case use ETH or an invariant.

> **Funds leave is for source tasks only.** On a deployed contract (a fork of the live chain), the attacker can gain funds by trading or arbitrage that has nothing to do with the target, so this template would pay for no bug. Use **Target loses** instead.

### Target loses

Something the target holds goes down by at least a smallest-drop amount (base units, default 1). Unlike *Funds leave*, this is tied to the target, so on a fork of the live chain it cannot come true through trading elsewhere.

| What it holds | Measured as |
|---|---|
| ETH | The target's ETH balance |
| An ERC-20 token | `balanceOf(target)` on a token you name |
| A Uniswap v4 position | Liquidity the target owns in a pool, read from the PoolManager's storage (the same slot v4's `StateLibrary` reads). Swaps do not change it; only removing liquidity does. |
| Any view | A `uint256` a contract returns for fixed arguments (advanced) |

> **Note** The check only sees that the value went down, not why. If anyone may lower it without a bug — a public sweep or collect, a withdraw anyone can call, fees paid out — a worker can be paid for that. Pick a value only a bug can lower.

### Role taken

A view on the target that names a privileged role, for example `owner()`, returns the attacker after the exploit. It must not already point at the attacker before.

### Invariant breaks

Two views on the target that return `uint256`, compared with `>=`, `<=` or `==`, for example `totalAssets() >= totalSupply()`. The rule must hold before the exploit and fail after it.

If the condition is already true before any exploit runs, the task itself is invalid and no one can be paid for it. Check this before you post.

## Target: source or a deployed contract

- **Unreleased source.** You paste one Solidity file with a `Scenario` contract (see above). The arbiter deploys it on a fresh chain and attacks `target()`. Nothing about your contract is public.
- **Deployed contract.** You give the address of a contract already live on Robinhood Chain. When you seal, your browser reads the newest block and pins the task a few blocks before it. The arbiter forks a copy of Robinhood Chain at that block and runs every exploit on the copy — the real chain is never touched. The address and block are sealed like the rest; workers read the verified source on Blockscout. Use this for a multi-file contract (a Uniswap v4 hook, for example) that cannot be rebuilt on a fresh chain.

> **Privacy limit for deployed contracts.** The arbiter reads the forked copy through an RPC provider, which can see which contract is forked and which storage slots an exploit reads. The source task keeps even that private.

## How the check runs

For every attempt the arbiter:

1. Compiles the exploit, and your source too for a source task (Foundry's `forge build`).
2. Starts a fresh local chain with chain id 4663. A source task uses a fixed timestamp; a deployed-contract task forks Robinhood Chain at the pinned block and pins block times to that block.
3. Deploys `Scenario` with your ETH and reads `target()`, or for a deployed contract uses the live contract at its address.
4. Deploys `Exploit` from a separate attacker account and gives it 10 ETH.
5. Reads the condition, calls `run(target)` once (up to 25 million gas), and reads it again.
6. Repeats steps 2 to 5 on a second fresh chain. Both runs must agree.

There are no cheat codes: the exploit can only do what a real contract can do. The arbiter has no outside network during a check, apart from the pinned fork reads for a deployed-contract task.

## After payment: the exploit and retests

Once a worker is paid for a sealed task, the task page gives you the exploit, sealed to your key. This is a rule of the task: it is written into the sealed terms, shown on the public task, and workers see it before they ask. Before payment nobody but the arbiter can open the exploit. Tasks posted before this rule existed, and open contests, do not hand over the exploit.

For a task with source, you can then send your fixed code, the whole file with the same `Scenario`, and the arbiter runs the same exploit on the original and on the fix. The fix is sealed to the arbiter in your browser and is not stored. You get **3 retests within 30 days of payment**, at no extra cost, and a signed result:

| Result | Meaning |
|---|---|
| Exploit stopped | It works on the original and no longer on the fixed code. The functions and the Scenario are unchanged. |
| Exploit still works | It makes the condition true on the fixed code too. |
| Not comparable | It did not work, but a function or the Scenario changed, which could be the only reason. This does not show that the bug is gone. |
| Not tested | The run gave no answer, for example because the fix does not compile. Not counted. |

It covers that one exploit. A changed exploit may still work, other bugs are not looked for, and it does not check that the contract still works for its users. The exploit is a working attack: do not publish it while the bug is live anywhere.

## Replay a check locally

You can run the same check on your own machine, with no arbiter, no escrow and no payment. Use it to **retest a fix** before you redeploy, or, as a worker, to try an exploit before spending an attempt.

It needs `forge` and `anvil` on your PATH (Foundry), and the exploit itself. From a checkout of the public repo:

```bash
node scripts/replay-exploit.ts \
  --original Vulnerable.sol \
  --target Fixed.sol \
  --exploit Exploit.sol \
  --condition @case.json
```

`--original` is the source the exploit worked on. `--target` is your fixed source, with the same Scenario. `case.json` holds `{ "condition": …, "scenarioEth": … }`; inline JSON works too.

It runs the exploit on the original first, then on the fixed code, and prints one of four results:

| Result | Exit code | Meaning |
|---|---|---|
| `EXPLOIT STOPPED` | 0 | It works on the original and no longer on the fixed code. The functions and the Scenario are unchanged. |
| `STILL EXPLOITABLE` | 1 | It still makes the condition true on the fixed code. |
| `NOT TESTED` | 2, or 3 if two runs disagreed | A source did not run, or the exploit does not work on the original. |
| `NOT COMPARABLE` | 4 | It did not work, but a function or the Scenario changed, which could be the only reason. The changes are listed. |

Without `--original` the tool runs the exploit on one source and never reports a fix. Until 30 December 2026 it did: it printed `FIX HOLDS` whenever the exploit failed, even when a function was only renamed and the bug was still there. If you relied on that result, run the retest again with `--original`.

A retest covers one exploit. A changed exploit may still work, other bugs are not looked for, and it does not check that the contract still works for its users.

## Tips for a good task

- **Make the scenario realistic.** Seed the deposits, balances and roles a real attacker would find.
- **Pick the narrowest condition** that captures the failure you fear. "Funds leave" (source) and "Target loses" (deployed) are the most common.
- **Keep bounties small.** The escrow contract is unaudited, so tasks are capped at 50 USDG.
- **Give enough attempts.** Workers often need two or three tries on a real system.

# Measurements

> The pass or fail bars we set for Kestrel, and the ones it failed. What we measured, what it cost, and what we did not ship.

Most claims about AI finding bugs are the vendor's own word. This page is the opposite: the bars we wrote for our own agent, the runs that failed them, and the features we did not ship because of it. The numbers below are ours, but the harness, the fixtures and the dataset are public, so you can run it yourself and get your own.

> **Note** Nothing here is an audit. A check can prove a bug exists, never that none exist. A result with no exploit is not proof that a contract is safe.

## How we measure

1. **The bar is written first.** Every run has a pass or fail bar, committed before the first call that costs money. A bar moved after the fact is worthless, so when we did change something mid-way we say so in the report.
2. **The runner is the judge, not the model.** A finding only counts if the exploit compiles, runs twice on a fresh chain and makes the stated condition true. Nothing a model asserts is reported.
3. **Controls are part of the set.** Every run includes correct contracts, and fixed twins of the vulnerable ones. A tool that flags those is worse than useless.

## Kestrel on real world contracts, 2026-12-07

Our first bar for taking Kestrel beyond our own test cases.

| | |
|---|---|
| Dataset | 30 contracts from `smartbugs/smartbugs-curated`, commit `230e649`: reentrancy 8, access control 8, arithmetic 7, unchecked calls 7. Sampled by file name at even spacing, chosen before the run |
| Bar | Setup fails on under 30%, and a real bug found in at least 40% of the contracts that set up |
| Result | **Failed.** As shipped, 0 of 30 set up at all. With a looser test setup, 28 of 30 set up, 2 were reported, **1 was a real bug: 4%** |

The cause was ours, not the dataset's: the automatic Scenario was written in Solidity 0.8 syntax while every contract in the set is 0.4 or 0.5, so nothing compiled.

The same run turned up a false positive on the live scan path. A correct ETH bank that happened to have `balanceOf` was reported as exploited, because the token check only saw the attacker's balance go up and did not account for the ETH they paid in. Depositing your own money looked like funds leaving. Fixed and deployed the same day: a guessed finding that paying could explain now has to hold when nothing is paid.

## The AI step, 2026-12-08

Kestrel v0 generates candidate exploits from fixed profiles. We measured whether a language model writing candidates would add anything, with the runner still judging. Two phases the same day, each case scanned twice, both runs had to hold.

| | Phase 1 | Phase 2 |
|---|---|---|
| Model calls | 451 | 360 |
| Spend | $0.5362 | $0.3629 |
| Automatic setup fails | 30 of 30 (100%) | 3 of 30 (10%) |
| Real bugs among contracts that set up, bar 40% | not measurable | 22% and 26% |
| New bugs the fixed search missed, bar 3 in both runs | n/a | 0 and 1 |
| False positives, bar 0 | 0 | 0 |
| Verdict | **Failed** | **Failed** |

Total spend: **$0.90**, against a hard cap in the code. Model route: OffRouter Locksley through an attested enclave.

The AI step was honest and cheap. Median cost per run was about half a cent, and it never reported something that did not run. It just did not find bugs the fixed search had missed. **It is not shipped.** The code sits switched off in the repository, and a new attempt would be a phase 3 with a new bar written first.

One change we made after the bar was set, recorded here because it cuts in our favour: before the phase 1 run we tightened the answer format instructions, after a smoke test showed the model failing on format rather than substance.

## What failing was worth

The value of the two failures was not the model, it was the diagnosis.

| Fix, no AI involved | Real world contracts where the plain search confirms a real bug |
|---|---|
| Starting point | 0 of 30 |
| Setup writes 0.4 and 0.5 syntax | 6 of 30 |
| Setup deploys helper contracts the target depends on, and Kestrel re-enters through payable withdraws | **9 of 30** |

Controls stayed clean throughout: 0 hits on the 5 fixed twins and the 4 correct contracts.

Some misses are by design. A scan is one transaction, so a bank that only pays out after a later block or an unlock time is out of reach.

## Solidity 0.8, 2026-12-17

The gap above was that every number here came from 0.4 and 0.5 code. This is the first run on 0.8.

Set: the 6 Ethernaut levels that are `pragma ^0.8.x`, import nothing, are reachable in one transaction
from on-chain data, and whose win condition fits our `role-taken` template. The ground truth is each
level's own `validateInstance`, not our reading. Each one also got a fixed twin, written by us.

| Bar, written first | Result |
|---|---|
| Setup deploys and the condition reads, at least 5 of 6 | **6 of 6** |
| Hits on a fixed twin, 0 of 6 | **0 of 6** |
| Real bugs confirmed, at least 2 of 6 | **3 of 6** |

Passed. The three hits were read by hand before being counted: `telephone` (take `owner` by calling from
a contract, so the `tx.origin` check passes), `fallback` (contribute a little, then send ETH straight to
`receive()`), `delegation` (send `pwn()` so the fallback `delegatecall`s it into the target's own storage).

The two gatekeeper levels did not get a run at all. Their only entry point takes a `bytes8`, which
Kestrel's generator cannot produce, so it dropped the function and tried nothing. That is our gap, it is
counted as a miss because the bar was fixed before we knew, and it is the first thing to fix.
Fixed on 2026-12-20: both levels now get 16 tries each and still miss, because their gates need an exact
amount of gas left, a key worked out from the sender, or a call from inside a constructor.

> **Note** Six cases, all one bug shape, from a set built to be hard for a human who knows they are being
> tested. It says Kestrel's fixed search carries over to 0.8 on this kind of bug. It does not say what
> Kestrel does on ordinary 0.8 code, and the solutions to every level are public, so this set can never be
> used to measure a model.

## Solidity 0.8, follow-up, 2026-12-21

Three changes after the run above, each measured before and after on the same cases:

1. Fixed-size bytes and every integer width as arguments (the gatekeeper gap).
2. A condition that reads a `bool` view (`locked()` becomes false, `top()` becomes true). That let in 4 more
   Ethernaut 0.8 levels: `vault`, `privacy`, `elevator`, `switch`, each with a fixed twin by us.
3. Values read from the target's storage. A `private` variable is still readable by anyone on chain, so
   when a function takes a key or a password, Kestrel now tries the words it finds in the first 16 storage
   slots. Signature arguments (`permit`, `v, r, s`) are left out, since storage never holds a signature.

| 10 Solidity 0.8 cases | Before | After |
|---|---|---|
| Setup deploys and the condition reads | 6 of 10 | **10 of 10** |
| Hits on a fixed twin | 0 of 10 | **0 of 10** |
| Real bugs confirmed | 3 of 10 | **5 of 10** |

The two new hits were read by hand: `vault` (the password, from storage slot 1) and `privacy` (the first
16 bytes of slot 5). Their fixed twins keep only a hash, so the same reads open nothing.

> **Note** No bar was written before this follow-up, and the storage step was built after we watched
> `vault` and `privacy` miss. These 10 cases are now cases the search was built on, not a test of it.
> The misses that remain (`elevator`, `switch`, both gatekeepers, `preservation`) need an exploit that
> answers a callback, hand-built calldata, or gas control, which the fixed search does not do.

## Where Kestrel stands today

From `docs/kestrel-results.md` in the repository, regenerated by `scripts/kestrel-bench.ts`:

| Set | Result |
|---|---|
| Fixtures, which the search was built on | 5 of 5 |
| Held out, written before the search strategies | 8 of 8 |
| Fixed twins wrongly reported | 0 of 5 |

> **Note** The 8th held out case, `private-password`, was found on 2026-12-21 by the storage step above, which we built knowing it was the one miss. It is no longer held out. The same people wrote the held out cases and the agent, so this is a sanity check, not an independent benchmark. A real hit rate needs cases from other people. That is the gap we would most like filled.

## Limits we have not closed

- **Token conditions can be satisfied by paying.** With a "funds leave" condition on a token, the check sees the attacker's balance rise, not why. If the scenario lets anyone buy, deposit for or claim that token, a worker can be paid without finding a bug. Confirmed against our own arbiter on 2026-12-07. The scan path is fixed; the arbiter measures it the same way and is not. The post form and [Writing a task](/docs/tasks.html) warn about it, and tools that use the SDK do not. Use ETH or an invariant.
- **Barely measured on modern code.** The real world set is all Solidity 0.4 and 0.5. The 0.8 runs above are 10 cases from one puzzle set, which is a start and not a hit rate.
- **The search is fixed patterns.** Kestrel confirms classes of bug it has strategies for. Everything else it cannot see, and silence from it means nothing.

## Run it yourself

```
git clone https://github.com/enclaus/platform
npm install
npm test
node scripts/kestrel-bench.ts
```

`fixtures/` and `fixtures-heldout/` are in the repository. The real world set is `smartbugs/smartbugs-curated` at commit `230e649`, Apache-2.0, and is not redistributed by us. Foundry fetches the old Solidity compilers it needs.

If you measure something different, or you have cases we would fail, we want them. Open an issue on [the repository](https://github.com/enclaus/platform).

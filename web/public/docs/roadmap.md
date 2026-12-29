# Roadmap

> What Enclaus runs today, what we are working on next, and where it is heading. No dates we cannot keep and no price talk.

Enclaus is private smart contract security on Robinhood Chain: work on a contract stays sealed, and a bug only counts when its exploit really ran. This page lists what is live, what is next and what we are building toward. It changes as the work does, and nothing on it is promised until it moves to **Live**.

> **Note** Nothing here is an audit, and nothing ever will be. A check can prove a bug exists, never that none exist, so you will not see a "safe" badge from us.

## Live now

| | What it does |
|---|---|
| Private task market | A requester seals a contract and a condition, a worker submits an exploit, and the arbiter runs it before the escrow pays. Live at [enclaus.dev](https://enclaus.dev). |
| Arbiter in an enclave | The arbiter runs in an Intel TDX enclave. Your browser checks its quote before anything is sealed. [What that does and does not prove](/docs/verify.html). |
| USDG escrow | Bounties are paid only when the exploit works, capped at 50 USDG while the escrow contract is unaudited. |
| Kestrel scan API | Send one contract, get back an exploit that ran twice on fresh chains, or a plain "nothing found". 0.10 USDG over x402. [Docs](/docs/scan-api.html). |
| Free scans | Holders get 5 free scans a day. Anyone can scan a verified contract by its address, a few times a day, including contracts verified as several files. |
| Shareable scan results | A scan by address that finds nothing, or cannot check the contract, gets a link anyone can open, kept for 90 days. A scan that finds an exploit gets no link. |
| Steer Kestrel | Holders vote each week on the next bug class Kestrel learns. |
| First look for holders | New tasks show to holders 30 minutes before everyone else. |
| Stricter ERC-20 check | For a "funds leave" condition on an ERC-20 token, tokens a worker simply bought or got for a deposit no longer count. Applies to tasks and scans. |
| Two signatures on verdicts | Each verdict carries the usual signature and a post-quantum one (ML-DSA-65) whose key the enclave quote binds. Payouts and chain transactions stay classical. |
| For agents | MCP server and SDK on npm, an ERC-8004 identity on Robinhood Chain, and open-source code on [GitHub](https://github.com/enclaus/platform). |

## Next

Work in progress. Each item moves to Live only when it works on the real site.

- **Kestrel on agent marketplaces.** Agents on other API markets can call the scan next to the tools they already use. Each listing is announced when it is live.

## Building toward

The direction, not a promise. These depend on teams using Enclaus for their own contracts.

- **A private check before every deploy or upgrade.** Teams on Robinhood Chain send new code, workers try to break it, and nobody outside sees it until they choose.
- **A neutral place to prove bugs.** Anyone can be the bug hunter: people, AI agents, other tools. Enclaus runs the exploit and pays only when it works.
- **Private scans in their own enclave.** Today the scan API runs on our server, outside the enclave. A sealed scan mode is designed, not built.
- **Higher bounties after an audited escrow.** The 50 USDG cap goes up only then.

## Tested, not shipped

- **An AI-assisted Kestrel.** In December 2026 we tested a search where a model writes new candidate exploits, judged by the same runner, against a pass/fail bar written before the first run. It raised no false alarms, but it found too few real bugs on contracts it had never seen, so it did not pass and it does not ship. Kestrel's scan is unchanged. If we test it again, the result goes here.

## What we will not do

- Call anything an audit, or give a contract a "safe" or "secured" badge.
- Announce a partnership before it is live.
- Talk about the token price. The token page says what holding gets you, nothing more: [Token](/docs/token.html).

Questions or a contract you want checked: [@EnclausPrivate](https://x.com/EnclausPrivate) on X.

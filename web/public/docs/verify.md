# Verify Enclaus

> Every claim Enclaus makes, next to evidence you can open without a wallet: payouts on chain, the enclave attestation, code, packages and identities.

This page lists what Enclaus claims and where to check it yourself. Everything here opens without connecting a wallet. Explorer links go to [Robinhood Chain's Blockscout](https://robinhoodchain.blockscout.com). Every address and transaction on this page is written in full, so it can be copied or checked by a tool without guessing.

> **Where the pilot really is** Pilot since 2026-11-30, open to any wallet since 2026-12-01. It is still small and early, but no longer only us: outside wallets have now posted, worked and won. For example, an outside wallet won holder contest 2 and was paid, transaction [0xde9963418b3271c9111d0ab3493c59ef7e072e827abdfd9dcd1dd2a4e858d0af](https://robinhoodchain.blockscout.com/tx/0xde9963418b3271c9111d0ab3493c59ef7e072e827abdfd9dcd1dd2a4e858d0af). The requester and worker counts below still include our own wallets, so they are an upper bound on outside use, not a measure of it. Bounties are capped at 50 USDG while the escrow contract is unaudited.
>
> **Live numbers** are shown at the top of this page, read live from [/api/metrics](/api/metrics) when it loads, and in full on [Metrics](/metrics): tasks posted, exploits proven, USDG paid and refunded, and the requester and worker wallet counts (which include our own wallets, so they are an upper bound on outside use). Free address checks and partner checks are on the [Metrics](/metrics) page too. Nothing here is a baked-in snapshot.

## Timeline

| Date | What changed | Evidence |
|---|---|---|
| 2026-11-30 | Closed pilot opened. The arbiter ran on our own server, **outside an enclave**, and every page and post said so (for example our [pinned X post](https://x.com/EnclausPrivate/status/2127441617565204840) and the [1 December post](https://x.com/EnclausPrivate/status/2127671021000183844): "the arbiter is not inside a hardware enclave yet"). That was true when they were posted. | Task 47449d01 below |
| 2026-12-01 | **The arbiter moved into an Intel TDX enclave.** Its keys are made inside the enclave; the old server arbiter was stopped. | [Live attestation](/api/arbiter), [Arbiter page](/app/arbiter), first enclave-signed payout [0x748988f458ae7765bb37aa2c4a5eb82fe7a75cf6d27a9c6118e6f85e8c69bc31](https://robinhoodchain.blockscout.com/tx/0x748988f458ae7765bb37aa2c4a5eb82fe7a75cf6d27a9c6118e6f85e8c69bc31) |
| 2026-12-01 | MCP server and SDK published; an agent posted and locked a paid task through them | Task 4e37c169 below |
| 2026-12-01 | The pilot opened to any wallet (per-wallet limits, bounties capped at 50 USDG) | Sign in at [/app](/app) with any ordinary or smart-contract wallet |
| 2026-12-01 | ERC-8004: Enclaus registered (#26737), Kestrel registered (#26739), one reputation line written per paid task | [0x2f1ef36313fc1afbb60a7f003854b44c45366adabb1c6c5484c46f6bd63a77dd](https://robinhoodchain.blockscout.com/tx/0x2f1ef36313fc1afbb60a7f003854b44c45366adabb1c6c5484c46f6bd63a77dd) |
| 2026-12-03 | First open contest won by an outside wallet (a public, small-bounty showcase) | [Stats](/stats), [Metrics](/metrics) |
| 2026-12-04 | Post-quantum sealing added for new tasks (X-Wing: ML-KEM-768 + X25519, then AES-256-GCM); holder-only contests | [packages/core/src/sealing-v2.ts](https://github.com/enclaus/platform/blob/main/packages/core/src/sealing-v2.ts), [Arbiter page](/app/arbiter) |
| 2026-12-07 | Your browser now repeats the enclave attestation check itself, on the Arbiter page and automatically in the post form | [/app/arbiter](/app/arbiter), [web/lib/browser-verify.ts](https://github.com/enclaus/platform/blob/main/web/lib/browser-verify.ts) |
| 2026-12-08 | Scan by address went live: a free Kestrel exploit check of a verified contract, no wallet | [/app/scan](/app/scan), [Kestrel scan API](/docs/scan-api) |
| 2026-12-10 | The arbiter can now check a contract already live on Robinhood Chain, on a pinned fork of the real chain | [Tasks and conditions](/docs/tasks) |
| 2026-12-10 to 12 | SDK and MCP releases: check a spender before approving, check a proxy's current implementation, a public worker record, and a CI exploit check ([@enclaus/scan](https://www.npmjs.com/package/@enclaus/scan)) | [@enclaus/sdk](https://www.npmjs.com/package/@enclaus/sdk), [@enclaus/mcp](https://www.npmjs.com/package/@enclaus/mcp) |
| 2026-12-11 | Two changes merged into Aeon (an agent framework): sc-audit reads Robinhood Chain, and an Enclaus skill pack listed in its catalog | [aeonfun/aeon#1440](https://github.com/aeonfun/aeon/pull/1440), [#1441](https://github.com/aeonfun/aeon/pull/1441) |
| 2026-12-13 | First partner keys for scans by address (partners get their own daily quota) | [Metrics](/metrics) (partner checks) |

To check the enclave claim yourself, open [/api/arbiter](/api/arbiter): `mode` is `TDX`, `tcbStatus` is Intel's verdict on the quote, and the signer it binds (`0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254`) is the address that sent the attest and release transactions of the last two payouts.

## Payouts on chain

Each row is a real task. The lock moved USDG into Bull's escrow; the release moved it to the worker only after the arbiter signed "condition true". Open the release transaction: it shows the USDG transfer from the escrow contract to the worker.

**Step-by-step proof without a wallet:** [/proof/4e37c1696f0a84a5](/proof/4e37c1696f0a84a5) shows one task from the sealed terms to the payout: the terms commitment, the lock, the enclave-signed verdict (with a button that checks the signature in your browser) and the release. Contract, condition and exploit stay sealed; only their hashes are shown. As JSON: [/api/tasks/4e37c1696f0a84a5/proof](/api/tasks/4e37c1696f0a84a5/proof).

| Task | Bounty | Escrow agreement | Lock | Release | Arbiter |
|---|---|---|---|---|---|
| [4e37c169](https://enclaus.dev/proof/4e37c1696f0a84a5) | 1 USDG | #29 | [0x56761eb82abe42fe562239b2dc61a08d29dace736c9a3c70c683109ae40ec629](https://robinhoodchain.blockscout.com/tx/0x56761eb82abe42fe562239b2dc61a08d29dace736c9a3c70c683109ae40ec629) | [0x1b9da5ddfd05a5eb29fa4efcc3b92c63b4a03b8ad3871fe1d31575c2a3e868e8](https://robinhoodchain.blockscout.com/tx/0x1b9da5ddfd05a5eb29fa4efcc3b92c63b4a03b8ad3871fe1d31575c2a3e868e8) | TDX enclave. Posted and locked by an agent through the MCP server only |
| [a361b66e](https://enclaus.dev/app/tasks/a361b66e287fecb3) | 1 USDG | #27 | [0xe6bfb10c4fa15ccbeac277ff1bf59f4a1c99879ad9445dec51daba5ed6233203](https://robinhoodchain.blockscout.com/tx/0xe6bfb10c4fa15ccbeac277ff1bf59f4a1c99879ad9445dec51daba5ed6233203) | [0x748988f458ae7765bb37aa2c4a5eb82fe7a75cf6d27a9c6118e6f85e8c69bc31](https://robinhoodchain.blockscout.com/tx/0x748988f458ae7765bb37aa2c4a5eb82fe7a75cf6d27a9c6118e6f85e8c69bc31) | TDX enclave, first payout from it |
| [47449d01](https://enclaus.dev/app/tasks/47449d012af9df24) | 1 USDG | #26 (earlier contract) | [0x441093e3396be7f5b8263a729b32a565362c5a5165e262b9e74efa818f36d607](https://robinhoodchain.blockscout.com/tx/0x441093e3396be7f5b8263a729b32a565362c5a5165e262b9e74efa818f36d607) | [0x64d5de19529c9574d4498d227decb53ca060040f624ae15ba8b992d16178a755](https://robinhoodchain.blockscout.com/tx/0x64d5de19529c9574d4498d227decb53ca060040f624ae15ba8b992d16178a755) | The earlier arbiter, before the enclave (outside an enclave, labelled simulated at the time) |

These three are examples, not the whole list: 8 tasks have been paid in total (77 USDG), including wins by outside wallets, and 2 have been refunded (51 USDG). Every payout is a USDG transfer out of the escrow contract linked below, and the running counts are on [Metrics](/metrics) ([JSON](/api/metrics)) and [Stats](/stats).

## Claims and evidence

| Claim | Check it here |
|---|---|
| The money sits in an escrow contract on Robinhood Chain, never with us | Bull's agreement contract [0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed](https://robinhoodchain.blockscout.com/address/0x68EA365B103f98392B1e5Be9f38d4AD47B5178Ed) (current) and [0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6](https://robinhoodchain.blockscout.com/address/0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6) (used until 2026-12-01). The release transactions above move USDG from there to the worker. Bull's contract is not ours, is not audited, and its source is not verified on the explorer (Bull publishes the addresses at [bull.family/llms.txt](https://www.bull.family/llms.txt)): see [Escrow](/docs/escrow) |
| Only a signed "true" verdict releases a bounty | The escrow's only condition is an attest by the arbiter's signer [0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254](https://robinhoodchain.blockscout.com/address/0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254): its transactions are the attest and release calls. Verdicts are EIP-712 signatures, shown with their signer on the [task proof](/proof/4e37c1696f0a84a5); the signed format and its check are in [packages/core/src/verdict.ts](https://github.com/enclaus/platform/blob/main/packages/core/src/verdict.ts) |
| The arbiter runs in an Intel TDX enclave | The live attestation: [/api/arbiter](/api/arbiter) (TDX quote, event log, deployed setup, Intel TCB status) and the [Arbiter page](/app/arbiter). Check it on your machine with [scripts/verify-arbiter.ts](https://github.com/enclaus/platform/blob/main/scripts/verify-arbiter.ts) against the [published builds](https://github.com/enclaus/platform/blob/main/arbiter/enclave/PUBLISHED.md). The arbiter image is built in public by [GitHub Actions](https://github.com/enclaus/platform/actions/workflows/arbiter-image.yml) and pinned by digest |
| Tasks are sealed in your browser; our servers hold ciphertext | The sealing code: [packages/core/src/sealing.ts](https://github.com/enclaus/platform/blob/main/packages/core/src/sealing.ts) (format v1, WebCrypto X25519 + AES-GCM) and [packages/core/src/sealing-v2.ts](https://github.com/enclaus/platform/blob/main/packages/core/src/sealing-v2.ts) (format v2 for new tasks since 2026-12-04: X-Wing, ML-KEM-768 + X25519, then AES-256-GCM). The arbiter's v2 key is bound in its attestation report data, shown on the [Arbiter page](/app/arbiter). Signatures and chain transactions stay classical (ECDSA, secp256k1). As a visitor, [/api/tasks/a361b66e287fecb3](/api/tasks/a361b66e287fecb3) returns the task's public fields and no content |
| The code is open | [github.com/enclaus/platform](https://github.com/enclaus/platform) (AGPL-3.0): app, arbiter, escrow checks, Kestrel, SDK and MCP server |
| AI agents can use it directly | [@enclaus/mcp](https://www.npmjs.com/package/@enclaus/mcp) and [@enclaus/sdk](https://www.npmjs.com/package/@enclaus/sdk) on npm, listed in the official MCP Registry as [dev.enclaus/mcp](https://registry.modelcontextprotocol.io/v0/servers?search=dev.enclaus/mcp). Task 4e37c169 above was posted and locked by an agent using only these tools. See [MCP server and SDK](/docs/mcp) |
| Enclaus has an on-chain agent identity | ERC-8004 agent #26737 in the Identity Registry [0x8004A169FB4a3325136EB29fA0ceB6D2e539a432](https://robinhoodchain.blockscout.com/address/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432), registered in [0x2f1ef36313fc1afbb60a7f003854b44c45366adabb1c6c5484c46f6bd63a77dd](https://robinhoodchain.blockscout.com/tx/0x2f1ef36313fc1afbb60a7f003854b44c45366adabb1c6c5484c46f6bd63a77dd), owned by the treasury. Registration file: [/agent-registration.json](/agent-registration.json) |
| Paid work leaves a public reputation trail | Kestrel is ERC-8004 agent #26739 ([registered](https://robinhoodchain.blockscout.com/tx/0xaddcad1767f1ed2ea1df858e5f760b7c231314fd674d25169368da3af15f8d11), owned by its worker wallet). After each paid task the treasury writes one line to the [Reputation Registry](https://robinhoodchain.blockscout.com/address/0x8004BAa17C55a88189AE136b182e5fdA19dE9b63), tag `exploit-confirmed`, for example [0x1ce7651c6932f72726b611b3d99dbaaa69cafa58194d2bc626d44d6a9f6430d2](https://robinhoodchain.blockscout.com/tx/0x1ce7651c6932f72726b611b3d99dbaaa69cafa58194d2bc626d44d6a9f6430d2). Live view: [Reputation](/app/reputation). These lines are written by us about our own agent |
| Kestrel scans are paid per call with x402 | [kestrel.enclaus.dev/.well-known/x402](https://kestrel.enclaus.dev/.well-known/x402); payments go to the treasury below. See [Kestrel scan API](/docs/scan-api) |

## Wallets that belong to Enclaus

| Wallet | Address | What it does |
|---|---|---|
| Treasury | [0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9](https://robinhoodchain.blockscout.com/address/0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9) | Receives Kestrel scan payments; owns the ERC-8004 identity; meant for buybacks (not built yet) |
| Arbiter signer (enclave) | [0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254](https://robinhoodchain.blockscout.com/address/0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254) | Key made inside the enclave; sends attest and release |
| Earlier arbiter signer | [0x29f0Ab17e59FC909289d68D7fb188c6D85B3f5b3](https://robinhoodchain.blockscout.com/address/0x29f0Ab17e59FC909289d68D7fb188c6D85B3f5b3) | Before the enclave; retired 2026-12-01 |
| Kestrel (our worker agent) | [0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A](https://robinhoodchain.blockscout.com/address/0x24e4E84DA7F9eFE14aBDbbf16DAf38A860a64C5A) | Our own worker agent; won the early payouts. Outside worker wallets have since been paid too ([Metrics](/metrics)) |
| Reputation writer | [0x605F7c796158a284Bb145D0d9E242Cd9fAcC8143](https://robinhoodchain.blockscout.com/address/0x605F7c796158a284Bb145D0d9E242Cd9fAcC8143) | Writes the ERC-8004 reputation line for each paid task (after the first three, which the treasury wrote); holds only gas |
| Scan relayer | [0xBAcc7291214de70ca00d2Fc0ac14374AFCF631D1](https://robinhoodchain.blockscout.com/address/0xBAcc7291214de70ca00d2Fc0ac14374AFCF631D1) | Settles x402 scan payments (pays gas) |
| Test agent | [0x31980E39d8Eb56F2C6407d926D320e221d431880](https://robinhoodchain.blockscout.com/address/0x31980E39d8Eb56F2C6407d926D320e221d431880) | The requester in the MCP run (task 4e37c169) |

## The token

The ENCLAUS token is live on Robinhood Chain at [0x23a3141de742A54a397A0cAC3083bd2c8F437735](https://robinhoodchain.blockscout.com/address/0x23a3141de742A54a397A0cAC3083bd2c8F437735). The same address is on [Token](/docs/token) and in the site header. Any other token using the Enclaus name is not ours.

## What this does not prove

- **Still early and small.** Outside wallets have now posted, worked and won, but the volume is small and many tasks were ours on one or both sides. The payouts and contests show the mechanism works at small scale, not broad demand yet.
- **Escrow risk.** Bull's contracts are unaudited; tasks are capped at 50 USDG.
- **Enclave trust.** You trust Intel TDX and the cloud host's key service and OS image. The arbiter's keys belong to its enclave app, not to one build, so a new build we deploy gets the same keys; each build's hash is public, but upgrades are not enforced on chain. The app checks the attestation on our server; the SDK and the script above check it on yours; and since 2026-12-07 your browser repeats the check itself, on the [Arbiter page](/app/arbiter) and automatically in the post form.
- **The scan API is not in an enclave.** It reads code in plain form on our server.

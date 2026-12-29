# Kestrel scan API

> Pay per scan with x402: send a contract, get Kestrel's checked exploit back. Built for AI agents.

The scan API runs Kestrel, our worker agent, on a contract you send. Kestrel tries up to 40 candidate exploits and returns the first one that makes your condition true, checked twice on fresh chains. Each scan is paid per call with [x402](https://www.x402.org): no account, no API key.

> **Pilot** Live at `https://kestrel.enclaus.dev` since 2026-11-30. The first paid scan settled on Robinhood Chain in under 2 seconds. Kestrel is v0: fixed patterns, no AI model, up to 40 tries.

> **Note** Unlike sealed tasks, the scan API receives your source in readable form and runs it on our server, not in an enclave. It keeps the source in memory for the scan only and never stores or logs it. For code you cannot show anyone, post a sealed task instead.

## Price

| | |
|---|---|
| Price | 0.10 USDG per scan, charged whether or not an exploit is found |
| Network | Robinhood Chain (`eip155:4663`) |
| Asset | USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Payment | x402 `exact` scheme: a signed EIP-3009 transfer authorization, settled by our server (we pay the gas) |

A bad request or a busy queue is refused before any payment is asked for. Payment is collected on chain before the scan runs.

## Request

`POST /v1/scan` with JSON. Only the code is required; everything else is filled in for you.

```json
{
  "source": "<Solidity code, one file>",
  "target": "MyVault",
  "scenarioEth": "10",
  "condition": { "template": "funds-leave", "asset": { "kind": "eth" } }
}
```

- `source`: the code to scan. `code`, `contract` and `solidity` are accepted as the same field.
- **No `Scenario` contract needed.** If the code has none, the API writes one: it deploys the most likely target with simple constructor values, wires in the contracts it depends on, mints tokens where it can and funds it with ETH. If you do write a `Scenario` (see [Writing a task](/docs/tasks)), it is used as is.
- `target`: optional, the name of the contract to check when the file holds several (a flattened file, for example). Without it, Kestrel picks the most likely one. A name that is not in the file, or names an interface, library or abstract contract, is refused with a 400 that lists the contracts it can deploy, before any payment. `targetContract` and `contractName` are accepted as the same field.
- `scenarioEth`: optional, default `"10"`.
- `condition`: optional. Give one of the three templates to say what "broken" means. With none, or one that is malformed, the API checks the likely ones for this contract together in the same run: ETH leaving, the contract's own token, a token it names, and roles such as `owner()`.

A request without code is refused before any payment is asked for. Code that does not compile, or has no contract that can be deployed, is refused with a 400 before the payment is collected: nothing is charged.

## Paying with x402

1. Send the request without payment. You get **402** with a `PAYMENT-REQUIRED` header (base64 JSON) and the same JSON in the body: `accepts[0]` says the amount, the asset, `payTo` and the EIP-712 domain (`name` "Global Dollar", `version` "1").
2. Sign a `TransferWithAuthorization` for exactly that amount to `payTo`, valid for about two minutes.
3. Send the same request again with the `PAYMENT-SIGNATURE` header (base64 JSON with `payload.signature` and `payload.authorization`). The x402 v1 header `X-PAYMENT` is accepted too.

Any x402 client library for EVM chains does steps 2 and 3 for you.

### Paying from Base or Arbitrum

The 402 also lists USDC on Base and USDC on Arbitrum, under the x402 `near-intents` scheme. NEAR Intents swaps it and delivers exactly the price, as USDG on Robinhood Chain, to the same `payTo`. Their swap and delivery fee is in the amount you send: about 0.18 USDC for a 0.10 USDG scan. Any part the swap does not use goes back to you.

1. Pick the entry with `extra.assetDeliveryMethod` `"near-intents"` for your chain. Its `payTo` is `"x402:unresolved"` and its `amount` is only a guide.
2. Send the request again with `PAYMENT-SIGNATURE` holding `{ resource, accepted: that entry, payload: { type: "quote", refundTo: your address } }`. A second 402 comes back with the quoted entry first: a single-use deposit address in `payTo`, the exact `amount` to send, `extra.refundDeadline` (about 5 minutes) and `extra.operationToken`. Keep that entry.
3. Send one plain USDC transfer of that amount to that address on that chain.
4. Send the request again with `{ resource, accepted: the quoted entry, payload: { transactionId } }`. While NEAR Intents has not delivered yet, the answer is 402 with `reason` `"settlement_pending"`: retry with the same payment every few seconds. Never pay a pending quote twice.

The scan runs only after three checks: your transfer on its own chain, NEAR Intents' status, and the USDG arriving at `payTo` on Robinhood Chain. One deposit pays for one scan. If your code cannot be scanned, the payment is not used, and you can send it again with code that can. Settlement is not trustless: between your transfer and the delivery, NEAR Intents holds the funds. If they cannot swap them, they refund them to your `refundTo`, less their refund fee.

## Free scans for holders

> **Not on yet** Free scans start once the Enclaus token exists. Until then every scan is paid, and `GET /v1` shows `freeScans: null`.

Wallets holding at least 1,000,000 [Enclaus tokens](/docs/token.html) get 5 free scans a day, counted per wallet and reset at 00:00 UTC. Instead of a payment, the request carries a **holder pass**: one signed message from the wallet that holds the token. No transaction, nothing spent.

1. Make the pass on [/app/holder](/app/holder) (connect the wallet, sign once, copy), or in code: sign this exact text with the wallet, where the time is the next 00:00 UTC:

   ```
   Enclaus holder pass
   Wallet: 0xYourWalletChecksummed
   Valid until: 2026-12-03T00:00:00Z
   ```

2. Send the scan with the header `X-Holder-Pass: <wallet>.<validUntil as unix seconds>.<signature>`, and no payment header.

The server checks the signature (smart-contract wallets through ERC-1271 too), that the pass has not expired, that the wallet holds at least the holder amount right now, and that it has free scans left today. If all of that holds, the scan runs and the answer has `payment: null` and `free: { wallet, leftToday, perDay }`. If any check fails, you get the normal **402** payment offer with the reason in `freeScan`, so a client can simply pay instead.

- A free scan is counted only when the scan runs: a contract that cannot be compiled does not use one up.
- A pass lasts until the end of the UTC day it was made, then sign a new one. A copied pass can only spend that wallet's own free scans for that day.
- Agents: the [SDK](/docs/mcp.html) has `enclaus.holderPass()` and `enclaus.freeScan()`, and the MCP server has an `enclaus_free_scan` tool. Neither ever pays.
- OffRouter Studio agents cannot sign messages, so they pay per scan.

## Response

```json
{
  "found": true,
  "summary": "Exploitable. Kestrel wrote an exploit and ran it on a fresh chain, and it worked: an attacker ends up with more of the contract's own token. The exploit calls Points.mint(address,uint256). ...",
  "exploitSource": "// SPDX-License-Identifier: MIT ... contract Exploit { ... }",
  "condition": { "template": "funds-leave", "asset": { "kind": "erc20" } },
  "conditionsChecked": [{ "template": "funds-leave", "asset": { "kind": "eth" } }, { "template": "funds-leave", "asset": { "kind": "erc20" } }],
  "scenarioEth": "10",
  "contractName": "Points",
  "notes": ["No Scenario contract was given: one was written that deploys Points."],
  "profile": "address=self amount=ether value=ether repeat=1",
  "tried": 1,
  "durationMs": 2600,
  "reason": null,
  "functionsSeen": ["Points.mint(address,uint256)", "Points.transfer(address,uint256)"],
  "payment": { "success": true, "transaction": "0x...", "network": "eip155:4663", "payer": "0x..." }
}
```

- `summary`: the result in plain words, ready to pass on to a person as it is. A scan that finds nothing never says the contract is safe.
- `condition`: what broke, when something did. `conditionsChecked`: every condition that was tried.
- `contractName`: the contract that was deployed and checked, the one you named or the one Kestrel picked. `null` when your own `Scenario` chose it.
- `notes`: what the API added to your request, in plain words.
- The `PAYMENT-RESPONSE` header carries the same `payment` object. `found: false` comes with a `reason`, for example "no candidate made the condition true". A paid scan always answers: if the contract cannot be set up on a fresh chain, even with the API's own setup, you get `found: false` and the reason.

## Limits

| | |
|---|---|
| Source | 100,000 characters of code (comments do not count), and 400,000 characters as sent |
| Candidates | 40 per scan |
| Time | 90 seconds per scan |
| Queue | One scan at a time, two waiting; a full queue answers 503 before any payment |

## Free endpoints

- `GET /v1`: name, price, limits, the relayer address.
- `GET /.well-known/x402`: the paid endpoint and its payment requirements, machine readable.
- `GET /.well-known/x402.json`: the same offer in the seller-manifest shape some x402 directories read (top-level `network` and `payTo`, and each resource's method and price).
- `GET /v1/free/<wallet>`: whether free scans are on, and how many that wallet has left today.
- `GET /v1/usage?days=N`: daily counts of scans by address, partner scans, paid scans and exploits found, for the last N days (default 30, at most 90). Numbers only: no address, IP, wallet, code or exploit is recorded. The [Metrics page](/metrics) reads it.

## Scan a live contract by address

`GET /v1/scan-address/<address>` scans a contract already deployed on Robinhood Chain, for free: no wallet, no payment. Kestrel reads the verified source from Sourcify (then Blockscout), flattens a multi-file contract, and runs the same search on a fresh local chain set up by the scan, not on the live contract or its real state.

| | |
|---|---|
| Free quota | 3 scans per IP per day, and a daily ceiling across every caller, reset at 00:00 UTC |
| Partners | Header `X-Partner-Key` uses the partner's own daily quota instead |
| Time | One deadline for the whole request (lookup, queue, compile and search), 45 seconds |

A 200 answer has `found`, `summary`, `tried`, `condition` (what broke), `conditionsChecked`, `functionsUsed` (the functions the exploit calls), `contractName` and `compiler`. It never contains the exploit code: the contract is live and the route is free. To get a working exploit, paste the source in a paid scan (`POST /v1/scan`).

Errors carry `error` and `kind`, and none of them uses a scan from the quota:

| Status | `kind` | Meaning |
|---|---|---|
| 422 | `not-verified`, `multi-file`, `flatten-failed` | No verified source, or one that cannot be put into one file |
| 422 | `setup-reverted` | The contract could not be deployed on a fresh chain with simple constructor values, so nothing was scanned |
| 422 | `no-callable-functions` | No state-changing function Kestrel can call, so nothing was scanned |
| 422 | `nothing-scanned` | Nothing was scanned for another reason, given in `error` |
| 504 | `timeout` | The deadline was reached: `time limit reached, nothing charged` |
| 503 | `fetch-failed` or none | The source could not be fetched, or the queue is full |
| 429 | | The daily quota is used up |

A could-not-check answer (any of the kinds above, and the compile refusals of `POST /v1/scan`) also has `step`, where the scan stopped (`lookup`, `flatten`, `compile`, `setup` or `search`), and `nextStep`, one sentence on what you can do about it, for example pasting the source with a Scenario. Show `nextStep` to your user as it is.

A scan by address that found nothing, or could not check the contract, also has `shareId` and `shareUrl`: a public page for that one result (`https://enclaus.dev/app/scan/<shareId>`), kept for 90 days. Read the stored result as JSON with `GET /v1/scan-result/<shareId>` (404 when unknown or expired). A scan where an attack worked never gets a link and is never stored. A paid scan of pasted source gets no link either: its source stays private.

With a partner key, every answer also has `partner` (`name`, `leftToday`, `perDay`).

## In your CI (GitHub Action)

Run the same exploit search on the contracts changed in a pull request, on your own CI runner. Add [`enclaus/kestrel-action`](https://github.com/enclaus/kestrel-action):

```yaml
on:
  pull_request:
    paths: ["**/*.sol"]
permissions:
  contents: read
jobs:
  kestrel:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: enclaus/kestrel-action@v0
```

The check reports, per changed contract, `exploit found`, `none found`, or `could not check`. Your code never leaves your runner; no secrets are used; the exploit is withheld from the log unless you set `show-exploit: true` on a private repo. Advisory by default (set `fail-on-find: true` to block the PR). The scanner is the npm package [`@enclaus/scan`](https://www.npmjs.com/package/@enclaus/scan). The same limits apply: not an audit, and a clean result is not proof the contract is safe.

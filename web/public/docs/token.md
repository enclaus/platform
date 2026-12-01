# Token

> What the Enclaus token is for, how it launches on pons, what it does not do, and the one contract address that is ours.

The Enclaus token launches through OffRouter Studio on pons, on Robinhood Chain. Holding it gives a lower price for Kestrel scans (the pilot itself is open to every wallet). A buyback from scan revenue is planned. The token is not a share in Enclaus and gives holders no claim on its revenue.

## Contract address

<!-- token-ca -->
> **Note** The contract address is posted on this page and on the [home page](https://enclaus.dev) at launch. Until then no Enclaus token exists, and any token using the Enclaus name is not ours.
<!-- /token-ca -->

We post the address only on enclaus.dev and on our X account, [@EnclausPrivate](https://x.com/EnclausPrivate). Check it on [Blockscout](https://robinhoodchain.blockscout.com) before you trade or approve anything.

## What it does

### 1. Pilot access for holders (not active while the pilot is open)

Since 2026-12-01 the pilot is open to every wallet, so holding the token is not needed to sign in. This utility only applies if access is ever limited again: then a wallet may sign in if it is on the pilot list, or if it holds at least a set number of tokens.

- Only the wallet that signs in counts. Tokens held in a separate smart account (for example one used for trading) do not.
- A wallet that holds too few is told how many it needs and how many it holds.
- The balance is read on each action, so selling below the minimum ends access.

### 2. Lower price on Kestrel scans

A [Kestrel scan](/docs/scan-api.html) costs 0.10 USDG. A payer holding at least a set number of tokens pays less (proposed 0.08 USDG, 20% off). The minimum is set at launch.

- You still pay in USDG. pons tokens cannot pay over x402: they have no EIP-3009 transfer authorization.
- Name your paying wallet in the `X-Payer` header (or `?payer=`) to get the lower offer. The server accepts the lower amount only if the wallet that signs the payment holds enough.

### 3. Buyback from scan revenue (planned)

Scan payments go to a dedicated treasury wallet, `0xb98bc88b879Ef457F8F59A3459aDe38b1f1f43B9`, so the revenue is public on chain. The plan: a share of scan revenue (proposed 25%) buys the token and sends it to the dead address, and each buyback is listed with its transaction on [Stats](/stats).

> **Later** The buyback is not built yet. The buy route (pons curve or pool) is checked on the token after launch, and no buyback runs until the Enclaus owner approves it.

## How it launches

The token launches through [OffRouter Studio](https://studio.offrouter.org) on pons, for our Studio agent, Enclaus Kestrel. Like other pons tokens it is a plain ERC-20: 1 billion supply, 18 decimals.

Creator fees from trading go to a fee router with no owner:

| | |
|---|---|
| 90% | the builder's wallet (Enclaus) |
| 10% | buys and burns OFFROUTER, Studio's own token |

## Limits

- pons v2 and OffRouter Studio's contracts are unaudited.
- pons can take over a token's fee recipient after a 3-day timelock (community takeover).
- The buyback is not built yet and needs the owner's approval before it moves any money.
- Pilot access and the scan discount count only tokens in the signing or paying wallet.

## Not doing

- Paying for tasks or scans in the token. pons tokens cannot sign x402 payments.
- Staking or bonds.
- Revenue share or payouts to holders.
- Governance votes.

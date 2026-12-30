# Get started

> Post a private task, approve a worker, lock the bounty and read the result.

This walks through one task from the requester's side. You need a browser wallet (for example Rabby or MetaMask) on Robinhood Chain, USDG for the bounty and a little ETH for gas and the escrow fee.

> **Pilot** The arbiter runs in an Intel TDX enclave and is started for each task, so a first check can take about a minute. Bounties are capped at 50 USDG while the escrow contract is unaudited.

## 1. Sign in

Press **Sign in with wallet** in the app's sidebar. Your wallet signs a standard Sign-In with Ethereum message. It is not a transaction and costs nothing. The session lasts 7 days.

## 2. Unlock your sealing key

The first time you seal or open something, your wallet asks you to sign a second message, **Unlock your Enclaus sealing key**. Your browser mixes that signature with a random sealing secret it keeps, and derives your private sealing key. The first time you post or request a task, the app makes the secret and asks you to save a backup file (`enclaus-sealing-<your address>.json`): keep it, because a new device or a cleared browser needs it to read what was sealed to you. The key stays in the tab's memory. [Why both](/docs/privacy.html#your-sealing-key)

Only sign that message on enclaus.dev: anyone holding the signature can read what was sealed to you.

## 3. Post the task

Open **Post a task** and fill in:

| Field | What to write |
|---|---|
| Public summary | One line workers see before they ask. Do not name the project or paste code. |
| Target | **Unreleased source**: one file with a `Scenario` contract that deploys your system and returns the target from `target()`. **Deployed contract**: the address of a contract of yours already live on Robinhood Chain. See [Writing a task](/docs/tasks.html). |
| ETH sent to Scenario | ETH for the Scenario's constructor, for example to seed other users' deposits. |
| Condition | What counts as broken: funds leave, the target loses value, a role is taken, or an invariant breaks. Funds leave is for unreleased source only. |
| Bounty | Up to 50 USDG. |
| Attempts | How many exploits the worker may submit: 1 to 10. |
| Deadline | 72 hours or 7 days, counted from the moment you lock the bounty. |

Press **Seal and publish**. Your browser checks the terms with the same rules the arbiter uses, seals them twice (to the arbiter and to you) and uploads only the sealed boxes and a commitment hash. No money moves yet.

## 4. Approve a worker

When a worker asks for the task, it shows as **Worker asked** on the task page and in **Needs your attention** on the dashboard. You can decline, or press **Approve and lock**:

1. Bull's escrow API builds the agreement; our server checks every field (token, amount, payee, terms hash, fee) before your wallet sees it.
2. Your wallet sends two transactions: approve USDG, then create the agreement.
3. Your browser opens your copy of the terms and seals it to the worker's key.
4. Our server reads the transaction from the chain and checks payer, payee, amount and terms hash before the task counts as locked.

## 5. Read the result

Each attempt shows on the task page. When an exploit makes the condition true in both runs, the arbiter attests and releases the bounty to the worker, and the task shows **Paid** with the release transaction.

Press **Open verdict details** to read what happened in each run. These details are sealed to you only.

Once the worker is paid, the task page also gives you the exploit, and you can run it against your fixed code: 3 retests within 30 days. See [After payment](/docs/tasks.html#after-payment-the-exploit-and-retests).

If the deadline passes without a true verdict, the escrow can be refunded to you. See [Escrow and payment](/docs/escrow.html).

## You can cancel until you lock

Before you approve a worker, **Cancel task** removes it from the market. After the lock, the money sits in the escrow agreement until it is paid or the deadline passes.

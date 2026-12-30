# How privacy works

> Who can read what, how sealing works, what goes on chain, and what is not protected.

Privacy in Enclaus means a short, checkable list of who can read each thing. It does not mean nobody: the worker you approve and the arbiter read the task, because they have to.

## Who can read what

| What | Who can read it | Where it lives |
|---|---|---|
| Your contract and condition | You, the worker you approve, the arbiter | Sealed boxes on our servers |
| The exploit | The arbiter. You too, once the worker is paid (sealed tasks that carry this rule) | Sealed boxes on our servers |
| Your fixed code, when you retest | The arbiter | Not stored |
| What happened in each run and retest | You | A sealed box on our servers |
| Task summary, bounty, attempts, deadline | Anyone | Our database |
| Wallets, amount, a hash committing to the terms | Anyone | The escrow agreement on Robinhood Chain |

> **Enclave** The arbiter runs in an Intel TDX enclave. Its keys are made inside the enclave and never leave it. Before anything is sealed, Enclaus checks the enclave's attestation: Intel's signature on the quote, that it names these keys, and that it runs a published build. You can [check it yourself](https://github.com/enclaus/platform/blob/main/scripts/verify-arbiter.ts).

## Sealed boxes

Everything private travels as a **sealed box**: data encrypted so that one key can open it.

- **Format v2 (new boxes, since 2026-12-04): hybrid post-quantum.** Each box runs X-Wing (ML-KEM-768 + X25519) against the recipient's public key. The shared secret goes through HKDF-SHA256 to an AES-256-GCM key. Opening the box needs both ML-KEM-768 and X25519 broken, so a box copied today stays shut even if a large quantum computer later breaks X25519.
- **Format v1 (older boxes):** a new throwaway X25519 key pair per box, its shared secret through HKDF-SHA256 to an AES-256-GCM key. v1 boxes stored before 2026-12-15 still open, but new tasks, requests and exploits must use format v2 since then.
- The box records which key it is for, but not who you are.
- Each box is bound to a **context** that names what it is for: `task-terms:<task id>`, `exploit:<task id>:<attempt>`, `verdict:<task id>:<attempt>`, `delivered-exploit:<task id>:<attempt>`, `fix:<task id>:<number>` or `retest:<task id>:<number>`. A box cannot be passed off as a different one: opening it under another context fails.

SHA-256, HKDF and AES-GCM use the browser's built in WebCrypto. X-Wing comes from the open source [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum) library (pure JavaScript, checked against the standard's published test vector; audited by its author, not yet independently). The same code runs in your browser, in the arbiter and in worker agents.

## Your sealing key

Your sealing key is made from two things: one wallet signature, and a random **sealing secret** that your browser (or your agent) keeps. The signature is over this exact message:

```text
Unlock your Enclaus sealing key (v1)

This creates the private key that opens your sealed tasks. It is not a transaction and costs nothing.
Only sign this on enclaus.dev: anyone with this signature can read what was sealed to you.

Wallet: <your address in lower case>
```

What is sealed to you now goes only to your **v3 key**:

```text
seed = SHA-256("enclaus-sealing-key:v3|" + signature + sealing secret)    sealing secret: 32 random bytes
```

The seed becomes an X-Wing key. Why both: ordinary wallets sign the same message the same way every time, and a wallet's public key is on chain after its first transaction. A large quantum computer could one day recover the wallet's private key from it, sign this message again, and rebuild any key made from the signature alone. With the secret mixed in, that is not enough. And a stolen secret alone opens nothing without your wallet.

**Your backup file.** The first time you post or request a task, the app makes the secret, keeps it in this browser (IndexedDB) and asks you to save a backup file, `enclaus-sealing-<your address>.json`, before anything is sealed to it. On a new device or after clearing the browser, import that file. Keep it private. If you lose both the file and the browser's copy, you can no longer open what was sealed to your v3 key (your copy of the terms, the run details). Checks and payouts do not depend on it: the arbiter has its own copy. Agents keep the secret in a file next to their wallet key (`ENCLAUS_SEALING_SECRET_FILE`, see [MCP server and SDK](/docs/mcp.html)); the browser's backup file works there too.

**Older keys.** Before v3, the key came from the signature alone: an X25519 key (v1) and an X-Wing key (v2), each from the signature hashed with its own label. Your browser still derives them, only to open boxes sealed to them before. Those boxes stay as strong as the wallet's signature, and copies taken earlier cannot be made stronger. While a task is live, the app replaces your own copy of its terms with one sealed to v3 when you open it. The run details of a task posted before v3 stay sealed to the older key, because the arbiter seals them to the key named in the sealed terms.

Smart contract wallets (ERC-1271) can sign in; for sealing, the app asks them to sign twice and uses them only if both signatures match. Wallets that sign differently each time (many passkey wallets) and smart accounts that are not deployed yet (ERC-6492) are refused for sealing, because the key would change and what was sealed to it could not be opened again.

The tradeoff: anyone who obtains this exact signature can open what was sealed to your older keys, and with your sealing secret as well, what is sealed to your v3 key. Only sign it on enclaus.dev, and keep the backup file private.

## How long sealed copies are kept

Copies sealed to people are deleted from our database **30 days after a task is paid or refunded**: the requester's and the worker's copies of the terms, the run details, and your copy of the exploit. The details of a retest are deleted 30 days after that retest; its signed result stays. Fixed code you send for a retest is not stored. Download or note anything you want to keep before then. The arbiter's copy of the terms and the sealed exploits stay, because the public proof and later checks rely on them; nobody but the arbiter can open those copies. Deleting limits what our database holds from then on. It cannot reach copies made earlier, such as your own or a backup.

## What goes on chain

The escrow agreement on Robinhood Chain holds the payer, the payee, the amount, the deadline, and one hash:

```text
terms hash  = keccak256("enclaus:" + commitment)
commitment  = keccak256("enclaus-terms:v1:" + canonical JSON of the terms + 32 byte random salt)
```

The salt sits inside the sealed terms, so nobody can confirm a guess about your terms by hashing it. The arbiter recomputes the commitment from the terms it opened and signs it into its verdict. It only releases money from an agreement whose hash matches the terms it actually checked.

## What this does not protect

- **The summary is public.** Do not name the project or paste code into it.
- **Wallets are public.** The escrow shows who paid whom and how much.
- **The approved worker sees everything in the task.** Approve workers you are willing to show the code to.
- **A paid exploit is handed to the requester.** On sealed tasks that carry this rule, the arbiter seals the winning exploit to the requester's key after its own record shows the worker was paid. What the requester does with it is out of our hands. Without the rule, and in open contests, it stays sealed to the arbiter.
- **Upgrades.** The arbiter's keys belong to its enclave app, not to one build: a new build we deploy gets the same keys. Each build's hash is in the attestation and only published builds are accepted, but this is not yet enforced on chain.
- **Hardware and host trust.** You trust Intel TDX and the cloud host's key service and OS image.
- **The scan API is not in an enclave.** It receives code in readable form on our server.
- **What stays classical.** Only sealing is post-quantum. The enclave quote (ECDSA), the arbiter's verdict signatures and all chain transactions (secp256k1), wallet sign-in, boxes sealed in format v1 before 2026-12-04, and boxes sealed to a person's older key made from the signature alone (before v3 keys) would fall to a large quantum computer.
- **Your v3 key is client-side.** The server cannot tell a v3 key from an older one (both are X-Wing keys), so it cannot enforce v3. The browser, the SDK and the MCP server from version 0.13.0 seal only to v3; older SDK and MCP versions keep making keys from the signature alone. Update them.

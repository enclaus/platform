# @enclaus/mortise-check

An **unofficial**, opt-in helper for [Mortise](https://github.com/mortiseagentvault/mortise) vault owners. A call adapter's list of targets never changes once the adapter is made, so the only moment to look at its targets is before `createCallAdapter`. This package checks each target first.

It is not part of Mortise and not made by Mortise. It does nothing on its own, never blocks a list and never throws for a target.

## What it sends, and where

Each unique target address goes to Enclaus's free scan by address (`https://kestrel.enclaus.dev`), a **third-party service**. That service fetches the contract's verified source and tries candidate exploits on a fresh local chain. It sees which addresses you check, your IP, and a client tag (`X-Enclaus-Client: mortise-check/<version>`). Nothing else leaves your machine. Use it only if you are fine with that.

## Use

```ts
import { checkCallTargets } from "@enclaus/mortise-check";

const { checks, limits } = await checkCallTargets(specs); // specs: anything with a `target` address
for (const c of checks) console.log(c.target, c.verdict, c.reason);
console.log(limits);
```

Each verdict is `exploit-found`, `none-found` or `could-not-check`, and carries `notProofSafe: true`. The service's exploit code is never returned.

Options: `scanUrl`, `partnerKey` (sent as `X-Partner-Key`, uses that key's daily quota instead of the free per-IP one), `timeoutMs` (default 150 s per target), `fetch`.

## What a verdict is not

- A third-party scan, not a review of the contract and not by Mortise.
- `none-found` means this search found no working exploit. It does not show the contract cannot be broken.
- Only verified contracts can be checked. An unverified target, or one that needs a complex setup, comes back `could-not-check`.
- The free quota is a few checks per IP a day; `rate-limited` and `busy` come back as `could-not-check`.

## Tests

`npm test` runs against a local HTTP server that answers the way the service does (the code reaches an outside HTTP service, not the chain or a contract). A live check is opt-in: `TARGET_CHECK_LIVE=1 npm test`.

MIT.

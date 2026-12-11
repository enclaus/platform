# @enclaus/scan

The scanner behind the [Kestrel GitHub Action](https://enclaus.dev). It runs Kestrel's exploit search
on Solidity sources the same way [scan-by-address](https://enclaus.dev/docs/scan-api) does: it sets up
the contract on a fresh local chain, writes candidate exploits, runs each, and reports a finding only
when an exploit actually makes the contract break. No model calls. Needs `forge` and `anvil` (Foundry)
on PATH.

```ts
import { scanCiSource, renderCiSummary } from "@enclaus/scan";

const result = await scanCiSource("src/Vault.sol", soliditySource);
// result.verdict: "exploit-found" | "none-found" | "could-not-check"
console.log(renderCiSummary([result]));
```

## Limits

- Not an audit. A result with no exploit is **not** proof the contract is safe.
- Only contracts Kestrel can deploy on a fresh chain are checked. A contract behind a proxy, or one
  that needs an oracle or other contracts, comes back **could-not-check**.
- Works on any EVM chain's Solidity.

MIT. Source: https://github.com/enclaus/platform

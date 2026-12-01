# @enclaus/sdk

Library for [Enclaus](https://enclaus.dev) on Robinhood Chain: sign in with a wallet, verify the arbiter's Intel TDX enclave locally, seal and post exploit-check tasks, lock bounties in Bull's USDG escrow (every transaction checked before signing), open terms, submit exploits, settle and refund.

```ts
import { EnclausClient } from "@enclaus/sdk";
import { privateKeyToAccount } from "viem/accounts";

const enclaus = new EnclausClient({ account: privateKeyToAccount(key) });
await enclaus.verifyArbiter();
const open = await enclaus.openTasks();
```

Docs: https://enclaus.dev/docs/mcp · MCP server: `@enclaus/mcp` · Code: https://github.com/enclaus/platform · MIT

# Security

Enclaus is in a closed pilot. The arbiter is SIMULATED (not yet in an enclave), the escrow (Bull) is
not audited, and tasks are capped at 50 USDG.

## Reporting a vulnerability

Please report privately first: use **Report a vulnerability** on this repository's Security tab
(GitHub private vulnerability reporting), or send a DM to [@EnclausPrivate](https://x.com/EnclausPrivate)
on X. Include what you found, how to reproduce it and what an attacker could do with it.

Of special interest: anything that lets someone read sealed task content, make the arbiter sign or
attest something it should not, release escrow without a true verdict, or sign in as another wallet.

# Published arbiter builds

The app accepts the arbiter's keys only if its enclave attestation verifies and its compose hash is
listed here (and in the app's ARBITER_COMPOSE_HASHES). Check it yourself:

    node scripts/verify-arbiter.ts https://73d9291b42cd573ecf0a1f077a0647b9189021f5-8080.dstack-pha1-prod9.phala.network 7028d1b0e4d9ff3bcca512ed07eba23bb2d54a61cfcef95b952aacd4ff28bb97

The enclave is stopped when idle; a stopped one does not answer (the app starts it for each task).

## Check that an image was built from this source

From the next arbiter build on, every image carries signed build provenance (Sigstore, signed with
the identity of the public `arbiter-image` workflow in enclaus/platform). One command checks that an
image digest was built by that workflow, from which commit and in which run:

    gh attestation verify oci://ghcr.io/enclaus/arbiter@<digest> --owner enclaus

Arbiter 0.5.0 (2026-12-19) is the first build with this attestation. The builds before it have none:
match their digest to the actions run named in the table instead.

| Date | Compose hash | Image | Signer | Notes |
|---|---|---|---|---|
| 2026-12-30 | `7028d1b0e4d9ff3bcca512ed07eba23bb2d54a61cfcef95b952aacd4ff28bb97` | `ghcr.io/enclaus/arbiter@sha256:985b041618a1c1988363ed6fe8aa00f14174e7534aebe00abf71be9a28ff0067` (enclaus/platform actions run 52786951998, signed build provenance) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Current. Arbiter 0.7.0: once a worker is paid, hands the exploit to the requester and retests fixed code with it, for tasks whose sealed terms say so; same app, same keys. The 2026-12-26 build stays accepted for rollback |
| 2026-12-26 | `d7267b029697cb524a784e6625ae3ed44f0e2fcb8934b6d56d54c571648b43bd` | `ghcr.io/enclaus/arbiter@sha256:22b0db3cb4a22d865c14ed0379e73a2131e2375f5b787500dfb9b78764c6fdec` (enclaus/platform actions run 51920877278, signed build provenance) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Arbiter 0.6.0: every verdict also carries an ML-DSA-65 (post-quantum) signature by a key bound in the quote (`verdictPublicKeyPq`); ERC-20 funds-leave counts more tokens only if the Exploit did not spend ETH on balance (buying or depositing is not a theft); the flag-flips condition; same app, same signer and keys |
| 2026-12-19 (retired) | `679557a507e93cfb86ca6524d080222b7c694226e922f72d5e3a2172693e69cf` | `ghcr.io/enclaus/arbiter@sha256:5ec304f708d863512c7554900cf12c0c73b0cc55bca4ae2435837c73d21a2a61` (enclaus/platform actions run 50499590553, signed build provenance) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Arbiter 0.5.0: settlement survives RPC timeouts and lost transaction hashes (never sends a second attest or release), and a path guard on compiled sources; same app, same signer and keys |
| 2026-12-10 (retired) | `3646d9e3038983eb528c93c3066de83b2878bdf0970fa1678c901f5534fcd699` | `ghcr.io/enclaus/arbiter@sha256:7564ee887b2d2acdb96e987168ff9922dcc4a979335f91392d054b87efce882a` (enclaus/platform actions run 48465190469) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Arbiter 0.4.0: deployed-contract (fork) tasks — a requester can seal a check against a live contract by address; the arbiter forks Robinhood Chain at the pinned block and reads the condition tied to the target (target-loses). Fork reads go through an RPC provider (ARBITER_RPC_URL), so a deployed-contract check is not networkless; source tasks are unchanged. Same app, same signer and keys |
| 2026-12-04 (retired) | `ce60fdaa569666794ad895da10b6383712412c14a0769396fde553a1ea8e2a39` | `ghcr.io/enclaus/arbiter@sha256:0cd0e188d7a715f19defa4d7e0d1901c2a09a24d61f7485f1e9f928515127b70` (enclaus/platform actions run 47306478997) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Arbiter 0.3.0: post-quantum sealing format v2 (X-Wing: ML-KEM-768 + X25519), its key bound in the quote; still opens v1 boxes; same app, same signer and v1 key |
| 2026-12-03 (retired) | `95163073739852942836973ba9ecc4196eae19d1d521d232c6e40d9d75b058bb` | `ghcr.io/enclaus/arbiter@sha256:2a7cce7e007ac1f5200bcd5cdfac7ba7759b4837e0535e9fb99efbec61985052` (enclaus/platform actions run 47031230748) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Arbiter 0.2.0: verdicts name the submitting wallet, release only to that payee, open contests; same app, same keys |
| 2026-12-01 (retired) | `8d7aaea4e8d934d0990c31223f13bf0b8ed71802af93aa2eaff259c12ecdb509` | `ghcr.io/enclaus/arbiter@sha256:80b048792f9c170fd582378128f7a69b728801efcc8898db6dc2dc6b4537814e` (enclaus/platform actions run 46633254352) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Bull's new agreement contract 0x68EA…78Ed; same app, same keys |
| 2026-12-01 (retired) | `5c8277461b12ed17a50439379f037979d9ab5ae7d3761ea2a55249743ea5b37b` | `ghcr.io/enclaus/arbiter@sha256:9b92f93e79d3196206367f32605a4931fc56eebdab87a565a54702ff9a2b3a08` (enclaus/platform actions run 46625858603) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Phala Cloud, tdx.medium, app id `73d9291b42cd573ecf0a1f077a0647b9189021f5`, Phala KMS, no pre-launch script, no SSH, logs private |

Limits, said plainly:
- Keys are per Phala app, not per build: whoever controls the app (Enclaus) could deploy another
  build to it and that build would get the same keys. Every build shows its compose hash in the
  attestation, and the app refuses keys from unlisted builds, but this is not yet enforced on chain
  (dstack's on-chain KMS would make every upgrade public by rule).
- Intel TDX and Phala's KMS and OS image are trusted; their bugs are out of our hands.
- The Kestrel scan API (kestrel.enclaus.dev) does not run in an enclave.
- "No outside network during a check" holds for source tasks only. A deployed-contract (fork)
  task reads the pinned chain state through an RPC provider, which sees the target address and the
  storage the exploit touches. The task and the exploit are still opened only inside the enclave.
- Post-quantum covers sealing (format v2, since arbiter 0.3.0) and, since arbiter 0.6.0, a second verdict
  signature (ML-DSA-65) next to the EIP-712 one. Payouts still rest on the secp256k1 signer: the escrow release
  and every chain transaction stay classical, as do the TDX quote (ECDSA), wallet sign-in, verdicts signed
  before 0.6.0, and boxes already sealed as v1.

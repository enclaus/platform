# Published arbiter builds

The app accepts the arbiter's keys only if its enclave attestation verifies and its compose hash is
listed here (and in the app's ARBITER_COMPOSE_HASHES). Check it yourself:

    node scripts/verify-arbiter.ts https://73d9291b42cd573ecf0a1f077a0647b9189021f5-8080.dstack-pha1-prod9.phala.network ce60fdaa569666794ad895da10b6383712412c14a0769396fde553a1ea8e2a39

The enclave is stopped when idle; a stopped one does not answer (the app starts it for each task).

| Date | Compose hash | Image | Signer | Notes |
|---|---|---|---|---|
| 2026-12-04 | `ce60fdaa569666794ad895da10b6383712412c14a0769396fde553a1ea8e2a39` | `ghcr.io/enclaus/arbiter@sha256:0cd0e188d7a715f19defa4d7e0d1901c2a09a24d61f7485f1e9f928515127b70` (enclaus/platform actions run 47306478997) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Current. Arbiter 0.3.0: post-quantum sealing format v2 (X-Wing: ML-KEM-768 + X25519), its key bound in the quote; still opens v1 boxes; same app, same signer and v1 key |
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
- Post-quantum covers sealing only (format v2, since arbiter 0.3.0). The TDX quote (ECDSA), verdict
  signatures and chain transactions (secp256k1), wallet sign-in, and boxes already sealed as v1 stay classical.

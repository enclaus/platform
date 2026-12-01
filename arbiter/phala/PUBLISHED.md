# Published arbiter builds

The app accepts the arbiter's keys only if its enclave attestation verifies and its compose hash is
listed here (and in the app's ARBITER_COMPOSE_HASHES). Check it yourself:

    node scripts/verify-arbiter.ts https://73d9291b42cd573ecf0a1f077a0647b9189021f5-8080.dstack-pha1-prod9.phala.network 5c8277461b12ed17a50439379f037979d9ab5ae7d3761ea2a55249743ea5b37b

The enclave is stopped when idle; a stopped one does not answer (the app starts it for each task).

| Date | Compose hash | Image | Signer | Notes |
|---|---|---|---|---|
| 2026-12-01 | `5c8277461b12ed17a50439379f037979d9ab5ae7d3761ea2a55249743ea5b37b` | `ghcr.io/enclaus/arbiter@sha256:9b92f93e79d3196206367f32605a4931fc56eebdab87a565a54702ff9a2b3a08` (enclaus/platform actions run 46625858603) | `0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254` | Phala Cloud, tdx.medium, app id `73d9291b42cd573ecf0a1f077a0647b9189021f5`, Phala KMS, no pre-launch script, no SSH, logs private |

Limits, said plainly:
- Keys are per Phala app, not per build: whoever controls the app (Enclaus) could deploy another
  build to it and that build would get the same keys. Every build shows its compose hash in the
  attestation, and the app refuses keys from unlisted builds, but this is not yet enforced on chain
  (dstack's on-chain KMS would make every upgrade public by rule).
- Intel TDX and Phala's KMS and OS image are trusted; their bugs are out of our hands.
- The Kestrel scan API (kestrel.enclaus.dev) does not run in an enclave.

# Fixtures: known answers for the check engine

Five bug classes, each as a vulnerable contract and a fixed twin, plus one exploit per class.
The runner must say "condition true" for every vulnerable target and "condition false" for every
safe one. These are test material only: small, deliberately broken contracts written for this repo.

Layout per case: `Vulnerable.sol` and `Safe.sol` (each defines a `Scenario` contract that deploys
and seeds the system and exposes `target()`), `Exploit.sol` (defines `Exploit` with
`run(address target)`), `case.json` (the condition and the ETH the Scenario starts with).

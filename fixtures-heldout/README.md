# Held-out cases for the worker agent (Kestrel)

Written for the benchmark only, before the agent's strategies were coded, so the hit rate is not
measured only on the five fixtures the runner was built with. Each is a small vulnerable contract in
the style of well-known CTF levels, written from scratch. There is no fixed twin and no reference
exploit: the runner decides objectively whether the condition came true.

Caveat: the same author wrote these and the agent, so this is a sanity check, not an independent
benchmark. `private-password` is expected to be missed by v0 (it needs reading raw storage).

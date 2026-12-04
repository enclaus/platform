-- Post-quantum sealing, format v2 (docs/pq-sealing-plan.md). A worker who asks for a task now gives
-- two sealing keys: `worker_key` (X25519, format v1, as before) and `worker_key_v2` (X-Wing, hybrid
-- post-quantum, 1216 bytes hex). The requester's browser seals the terms to the v2 key when there is
-- one; an older SDK that only knows v1 still finds `worker_key`. NULL for older requests.

ALTER TABLE tasks ADD COLUMN worker_key_v2 TEXT;

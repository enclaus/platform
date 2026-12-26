-- Post-quantum verdict signatures (docs/plan-pq-v3.md, Part 2). From arbiter 0.6.0 on, every verdict
-- carries an ML-DSA-65 signature next to the EIP-712 one, by the key the enclave quote binds
-- (verdictPublicKeyPq in /attestation). Stored as hex (about 6.6 KB per attempt). NULL for attempts
-- judged by an older arbiter, which had no such key.

ALTER TABLE attempts ADD COLUMN pq_signature TEXT;

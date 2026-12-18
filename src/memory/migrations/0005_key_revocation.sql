-- Additive owner-bound sequence revocation thresholds per collection (receipts and purges share one sequence).
-- Existing explicitly revoked keys are recorded as legacy time-only revocations: no cutoff is invented for them.

CREATE TABLE IF NOT EXISTS memory_attestation_key_revocations (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, revoked_at_ms INTEGER NOT NULL,
 seq_revocation INTEGER NOT NULL CHECK(seq_revocation IN (0,1)),
 PRIMARY KEY(owner_id,key_id),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id));

CREATE TABLE IF NOT EXISTS memory_attestation_revocation_thresholds (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, collection_id TEXT NOT NULL,
 cutoff_seq INTEGER NOT NULL CHECK(cutoff_seq >= 0), cutoff_hash TEXT NOT NULL,
 PRIMARY KEY(owner_id,key_id,collection_id),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_key_revocations(owner_id,key_id));

CREATE INDEX IF NOT EXISTS idx_memory_attestation_revocation_thresholds_owner ON memory_attestation_revocation_thresholds(owner_id,collection_id);

INSERT OR IGNORE INTO memory_attestation_key_revocations(owner_id,key_id,revoked_at_ms,seq_revocation)
 SELECT owner_id,key_id,revoked_at_ms,0 FROM memory_attestation_keys WHERE revoked_at_ms IS NOT NULL;

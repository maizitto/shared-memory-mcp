-- Additive receipt attestation (ES256 hash chain). Apply once to existing installations.

CREATE TABLE IF NOT EXISTS memory_attestation_keys (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')),
 public_key_jwk TEXT NOT NULL, label TEXT NOT NULL, created_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER,
 PRIMARY KEY(owner_id,key_id));

CREATE TABLE IF NOT EXISTS memory_receipt_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, request_id TEXT NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,request_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,collection_id,request_id) REFERENCES memory_receipts(owner_id,collection_id,request_id) ON DELETE CASCADE,
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id));

CREATE INDEX IF NOT EXISTS idx_memory_receipt_attestations_chain ON memory_receipt_attestations(owner_id,collection_id,seq);

-- Signed purge events share the receipt chain sequence (seq is unique across both tables per collection).
CREATE TABLE IF NOT EXISTS memory_purge_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, fact_id TEXT NOT NULL,
 last_version INTEGER NOT NULL, purged_by TEXT NOT NULL, purged_at_ms INTEGER NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,fact_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id));

CREATE INDEX IF NOT EXISTS idx_memory_purge_attestations_chain ON memory_purge_attestations(owner_id,collection_id,seq);

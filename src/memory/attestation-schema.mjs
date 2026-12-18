/** Additive receipt attestation tables: owner public keys and a per-collection hash chain of signed receipts. */
export const ATTESTATION_SCHEMA = [
`CREATE TABLE IF NOT EXISTS memory_attestation_keys (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')),
 public_key_jwk TEXT NOT NULL, label TEXT NOT NULL, created_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER,
 PRIMARY KEY(owner_id,key_id))`,
`CREATE TABLE IF NOT EXISTS memory_attestation_key_revocations (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, revoked_at_ms INTEGER NOT NULL,
 seq_revocation INTEGER NOT NULL CHECK(seq_revocation IN (0,1)),
 PRIMARY KEY(owner_id,key_id),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id))`,
`CREATE TABLE IF NOT EXISTS memory_attestation_revocation_thresholds (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, collection_id TEXT NOT NULL,
 cutoff_seq INTEGER NOT NULL CHECK(cutoff_seq >= 0), cutoff_hash TEXT NOT NULL,
 PRIMARY KEY(owner_id,key_id,collection_id),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_key_revocations(owner_id,key_id))`,
`CREATE INDEX IF NOT EXISTS idx_memory_attestation_revocation_thresholds_owner ON memory_attestation_revocation_thresholds(owner_id,collection_id)`,
`CREATE TABLE IF NOT EXISTS memory_receipt_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, request_id TEXT NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,request_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,collection_id,request_id) REFERENCES memory_receipts(owner_id,collection_id,request_id) ON DELETE CASCADE,
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id))`,
`CREATE INDEX IF NOT EXISTS idx_memory_receipt_attestations_chain ON memory_receipt_attestations(owner_id,collection_id,seq)`,
`CREATE TABLE IF NOT EXISTS memory_purge_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, fact_id TEXT NOT NULL,
 last_version INTEGER NOT NULL, purged_by TEXT NOT NULL, purged_at_ms INTEGER NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,fact_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id))`,
`CREATE INDEX IF NOT EXISTS idx_memory_purge_attestations_chain ON memory_purge_attestations(owner_id,collection_id,seq)`,
`CREATE TABLE IF NOT EXISTS memory_chain_links (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq >= 1),
 kind TEXT NOT NULL CHECK(kind IN ('receipt', 'purge')), ref_id TEXT NOT NULL, prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 PRIMARY KEY(owner_id,collection_id,seq))`,
`CREATE TRIGGER IF NOT EXISTS memory_chain_link_receipt_ins BEFORE INSERT ON memory_receipt_attestations BEGIN
 INSERT INTO memory_chain_links(owner_id,collection_id,seq,kind,ref_id,prev_hash,chain_hash) VALUES(NEW.owner_id,NEW.collection_id,NEW.seq,'receipt',NEW.request_id,NEW.prev_hash,NEW.chain_hash);
END`,
`CREATE TRIGGER IF NOT EXISTS memory_chain_link_purge_ins BEFORE INSERT ON memory_purge_attestations BEGIN
 INSERT INTO memory_chain_links(owner_id,collection_id,seq,kind,ref_id,prev_hash,chain_hash) VALUES(NEW.owner_id,NEW.collection_id,NEW.seq,'purge',NEW.fact_id,NEW.prev_hash,NEW.chain_hash);
END`,
`CREATE TRIGGER IF NOT EXISTS memory_chain_link_receipt_del AFTER DELETE ON memory_receipt_attestations BEGIN
 DELETE FROM memory_chain_links WHERE owner_id=OLD.owner_id AND collection_id=OLD.collection_id AND seq=OLD.seq AND kind='receipt';
END`,
`CREATE TRIGGER IF NOT EXISTS memory_chain_link_purge_del AFTER DELETE ON memory_purge_attestations BEGIN
 DELETE FROM memory_chain_links WHERE owner_id=OLD.owner_id AND collection_id=OLD.collection_id AND seq=OLD.seq AND kind='purge';
END`,
];

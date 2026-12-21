-- Public v0.8 + OAuth upgrade. Apply as one D1 migration with writers paused.
-- Current fresh bootstraps already include these objects.

CREATE TABLE IF NOT EXISTS memory_collection_settings (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL,
 capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10000),
 updated_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id));

CREATE TABLE IF NOT EXISTS memory_attestation_keys (
 owner_id TEXT NOT NULL, key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')),
 public_key_jwk TEXT NOT NULL, label TEXT NOT NULL, created_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER,
 PRIMARY KEY(owner_id,key_id));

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

CREATE TABLE IF NOT EXISTS memory_receipt_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, request_id TEXT NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,request_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,collection_id,request_id) REFERENCES memory_receipts(owner_id,collection_id,request_id) ON DELETE CASCADE,
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id));

CREATE INDEX IF NOT EXISTS idx_memory_receipt_attestations_chain ON memory_receipt_attestations(owner_id,collection_id,seq);

CREATE TABLE IF NOT EXISTS memory_purge_attestations (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, fact_id TEXT NOT NULL,
 last_version INTEGER NOT NULL, purged_by TEXT NOT NULL, purged_at_ms INTEGER NOT NULL,
 seq INTEGER NOT NULL CHECK(seq >= 1), prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 key_id TEXT NOT NULL, alg TEXT NOT NULL CHECK(alg IN ('ES256')), signature_b64 TEXT NOT NULL, signed_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id,fact_id), UNIQUE(owner_id,collection_id,seq),
 FOREIGN KEY(owner_id,key_id) REFERENCES memory_attestation_keys(owner_id,key_id));

CREATE INDEX IF NOT EXISTS idx_memory_purge_attestations_chain ON memory_purge_attestations(owner_id,collection_id,seq);

CREATE TABLE IF NOT EXISTS memory_chain_links (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq >= 1),
 kind TEXT NOT NULL CHECK(kind IN ('receipt', 'purge')), ref_id TEXT NOT NULL, prev_hash TEXT NOT NULL, chain_hash TEXT NOT NULL,
 PRIMARY KEY(owner_id,collection_id,seq));

CREATE TRIGGER IF NOT EXISTS memory_chain_link_receipt_ins BEFORE INSERT ON memory_receipt_attestations BEGIN
 INSERT INTO memory_chain_links(owner_id,collection_id,seq,kind,ref_id,prev_hash,chain_hash) VALUES(NEW.owner_id,NEW.collection_id,NEW.seq,'receipt',NEW.request_id,NEW.prev_hash,NEW.chain_hash);
END;

CREATE TRIGGER IF NOT EXISTS memory_chain_link_purge_ins BEFORE INSERT ON memory_purge_attestations BEGIN
 INSERT INTO memory_chain_links(owner_id,collection_id,seq,kind,ref_id,prev_hash,chain_hash) VALUES(NEW.owner_id,NEW.collection_id,NEW.seq,'purge',NEW.fact_id,NEW.prev_hash,NEW.chain_hash);
END;

CREATE TRIGGER IF NOT EXISTS memory_chain_link_receipt_del AFTER DELETE ON memory_receipt_attestations BEGIN
 DELETE FROM memory_chain_links WHERE owner_id=OLD.owner_id AND collection_id=OLD.collection_id AND seq=OLD.seq AND kind='receipt';
END;

CREATE TRIGGER IF NOT EXISTS memory_chain_link_purge_del AFTER DELETE ON memory_purge_attestations BEGIN
 DELETE FROM memory_chain_links WHERE owner_id=OLD.owner_id AND collection_id=OLD.collection_id AND seq=OLD.seq AND kind='purge';
END;

DROP TRIGGER memory_commit_guard;
CREATE TRIGGER memory_commit_guard BEFORE INSERT ON memory_receipts BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_proposals p JOIN memory_approvals a ON a.proposal_id=p.id
 WHERE p.id=NEW.proposal_id AND a.id=NEW.approval_id AND p.owner_id=NEW.owner_id
 AND p.collection_id=NEW.collection_id AND a.owner_id=NEW.owner_id AND a.collection_id=NEW.collection_id
 AND p.digest=NEW.digest AND a.digest=NEW.digest AND p.request_id=NEW.request_id
 AND p.fact_id=NEW.fact_id AND p.operation=NEW.operation AND NEW.version=p.expected_version+1
 AND p.status='approved' AND a.consumed_at_ms IS NULL
 AND p.expires_at_ms>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AND a.expires_at_ms>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) THEN RAISE(ABORT,'APPROVAL_REQUIRED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_facts f WHERE f.owner_id=NEW.owner_id
 AND f.collection_id=NEW.collection_id AND f.id=NEW.fact_id AND f.deleted=1) THEN RAISE(ABORT,'DELETED_ID') END;
 SELECT CASE WHEN NEW.operation='delete' AND NOT EXISTS(SELECT 1 FROM memory_facts f
 WHERE f.owner_id=NEW.owner_id AND f.collection_id=NEW.collection_id AND f.id=NEW.fact_id) THEN RAISE(ABORT,'NOT_FOUND') END;
 SELECT CASE WHEN NEW.operation='put' AND NOT EXISTS(SELECT 1 FROM memory_facts f WHERE f.owner_id=NEW.owner_id AND f.collection_id=NEW.collection_id AND f.id=NEW.fact_id)
 AND (SELECT COUNT(*) FROM memory_facts f WHERE f.owner_id=NEW.owner_id AND f.collection_id=NEW.collection_id AND f.deleted=0)>=COALESCE((SELECT capacity FROM memory_collection_settings s WHERE s.owner_id=NEW.owner_id AND s.collection_id=NEW.collection_id),200) THEN RAISE(ABORT,'CAPACITY_REACHED') END;
 SELECT CASE WHEN NEW.version!=COALESCE((SELECT version FROM memory_facts f WHERE f.owner_id=NEW.owner_id
 AND f.collection_id=NEW.collection_id AND f.id=NEW.fact_id),0)+1 THEN RAISE(ABORT,'VERSION_CONFLICT') END;
END;

-- Additive configurable capacity per collection (default 200, up to 10000). Apply once to existing installations.

CREATE TABLE IF NOT EXISTS memory_collection_settings (
 owner_id TEXT NOT NULL, collection_id TEXT NOT NULL,
 capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10000),
 updated_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,collection_id));

DROP TRIGGER IF EXISTS memory_commit_guard;

CREATE TRIGGER IF NOT EXISTS memory_commit_guard BEFORE INSERT ON memory_receipts BEGIN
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

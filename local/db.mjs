/**
 * Local runtime storage: one SQLite file shared by every process that opens it.
 * Node SQLite behind the small D1 surface the ledger uses (prepare/bind/first/all/run/batch).
 * This folder is never imported by the Worker; `npm run check` fails if Node code reaches the bundle.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { SCHEMA } from '../src/memory/schema.mjs';
import { LEXICAL_SCHEMA } from '../src/memory/lexical-schema.mjs';
import { RETENTION_SCHEMA } from '../src/memory/retention.mjs';
import { ATTESTATION_SCHEMA } from '../src/memory/attestation-schema.mjs';
import { GENESIS_HASH, verifyReceiptSnapshot } from '../src/memory/attestation.mjs';
import { LOCAL_USAGE_SCHEMA } from './usage.mjs';
import { LOCAL_SIGNING_TRACE_SCHEMA } from './signing-trace.mjs';
import { LOCAL_PROPOSAL_OUTCOMES_SCHEMA } from './proposal-outcomes.mjs';
import { identifier, isCurrent, MemoryError } from '../src/memory/ledger.mjs';

/**
 * Local search reads the live facts, so there is no derived index to wait for. These triggers mark each committed
 * version as indexed (and its job done); otherwise every fact would report index_status "pending" for ever.
 * Local only: the cloud schema and the generated migrations are untouched.
 */
// Point reads, latest-receipt checks and bounded trust metadata lookups.
const LOCAL_RECEIPT_INDEX = 'CREATE INDEX IF NOT EXISTS local_receipts_by_fact ON memory_receipts(owner_id,collection_id,fact_id,version)';

// Use the same JSON parser as fact views/digest verification. SQLite's JSON
// lookup would choose a different occurrence of a duplicate member in a
// directly edited row, potentially hiding an authenticated inbound conflict.
function relationTargets(payloadJson, collection, conflictsOnly) {
  const { links, witnesses } = JSON.parse(payloadJson);
  const ids = [];
  if (Array.isArray(links)) for (const l of links) {
    if (typeof l?.target_id === 'string' && (!conflictsOnly || l.type === 'contradicts' || l.type === 'supersedes')) ids.push(l.target_id);
  }
  if (!conflictsOnly && Array.isArray(witnesses)) for (const w of witnesses) {
    if (w?.kind === 'fact_version' && typeof w.fact_id === 'string' &&
        (typeof w.collection !== 'string' || w.collection === collection)) ids.push(w.fact_id);
  }
  return JSON.stringify(ids);
}
const LOCAL_SCHEMA = [
  `CREATE TRIGGER IF NOT EXISTS local_fact_inserted AFTER INSERT ON memory_facts BEGIN
 UPDATE memory_facts SET indexed_version=NEW.version WHERE owner_id=NEW.owner_id AND collection_id=NEW.collection_id AND id=NEW.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS local_fact_versioned AFTER UPDATE OF version ON memory_facts BEGIN
 UPDATE memory_facts SET indexed_version=NEW.version,indexed_fingerprint=NULL WHERE owner_id=NEW.owner_id AND collection_id=NEW.collection_id AND id=NEW.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS local_job_done AFTER INSERT ON memory_index_jobs BEGIN
 UPDATE memory_index_jobs SET state='done' WHERE rowid=NEW.rowid;
END`
];

const LOCAL_VECTOR_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS local_memory_vectors (
 id TEXT PRIMARY KEY,
 namespace TEXT NOT NULL,
 owner_id TEXT NOT NULL,
 collection_id TEXT NOT NULL,
 fact_id TEXT NOT NULL,
 version INTEGER NOT NULL,
 chunk INTEGER NOT NULL,
 embedding_version TEXT NOT NULL,
 dimensions INTEGER NOT NULL,
 values_json TEXT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_local_memory_vectors_ns ON local_memory_vectors(namespace, embedding_version)`
];

export const DEFAULT_COLLECTION = 'shared';
export const LOCAL_OWNER = 'local-owner';

/** Local owners can discover more collections than one MCP client can be granted. */
export function parseOwnerCollections(input) {
  if (input === undefined || input === null || input === '') return [DEFAULT_COLLECTION];
  const raw = Array.isArray(input) ? input.flatMap(item => String(item).split(',')) : String(input).split(',');
  const out = [];
  for (const part of raw) {
    const col = part.trim();
    if (!col) continue;
    identifier(col);
    if (!out.includes(col)) out.push(col);
  }
  return out.length ? out : [DEFAULT_COLLECTION];
}

/** Limit each explicit configuration and assistant to eight collections. */
export function parseCollections(input) {
  const out = parseOwnerCollections(input);
  if (out.length > 8) throw new MemoryError('INVALID_ARGUMENTS');
  return out;
}

const sortCollections = rows => {
  const cols = rows.map(r => r.collection_id).filter(Boolean).sort((a, b) => a === DEFAULT_COLLECTION ? -1 : b === DEFAULT_COLLECTION ? 1 : a.localeCompare(b));
  return cols.length ? cols : [DEFAULT_COLLECTION];
};

/** Return all collections with stored facts or pending proposals in this database ("shared" first when present). */
export async function discoverCollections(db, owner = LOCAL_OWNER, now = Date.now()) {
  const rows = (await db.prepare(`SELECT DISTINCT collection_id FROM (
    SELECT collection_id FROM memory_facts WHERE owner_id=? AND deleted=0
    UNION
    SELECT collection_id FROM memory_proposals WHERE owner_id=? AND status='pending' AND expires_at_ms>?
  )`).bind(owner, owner, now).all()).results ?? [];
  return sortCollections(rows);
}

/** Collections that also appear in the receipt/purge ledger, for verify after only deletes or purges. */
export async function discoverReceiptCollections(db, owner = LOCAL_OWNER, now = Date.now()) {
  const rows = (await db.prepare(`SELECT DISTINCT collection_id FROM (
    SELECT collection_id FROM memory_facts WHERE owner_id=?
    UNION
    SELECT collection_id FROM memory_proposals WHERE owner_id=? AND status='pending' AND expires_at_ms>?
    UNION
    SELECT collection_id FROM memory_receipts WHERE owner_id=?
    UNION
    SELECT collection_id FROM memory_purges WHERE owner_id=?
  )`).bind(owner, owner, now, owner, owner).all()).results ?? [];
  return sortCollections(rows);
}

/** Owner audit discovery only. Seek to each next distinct collection using the
 * (owner_id, collection_id, …) primary keys rather than reading all history. */
export async function discoverStudioHistoryCollections(db, owner = LOCAL_OWNER) {
  const found = new Set();
  for (const table of ['memory_facts', 'memory_receipts', 'memory_purges']) {
    const { results = [] } = await db.prepare(`WITH RECURSIVE names(collection_id) AS (
      SELECT MIN(collection_id) FROM ${table} WHERE owner_id=?1
      UNION ALL
      SELECT (SELECT MIN(collection_id) FROM ${table} WHERE owner_id=?1 AND collection_id>names.collection_id)
        FROM names WHERE collection_id IS NOT NULL
    ) SELECT collection_id FROM names WHERE collection_id IS NOT NULL`).bind(owner).all();
    for (const { collection_id } of results) found.add(collection_id);
  }
  return [...found];
}

export function defaultDatabasePath(env = process.env) {
  if (env.SHARED_MEMORY_DB) return env.SHARED_MEMORY_DB;
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'memory.db');
}

export function defaultKeysDir(env = process.env) {
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'keys');
}

/** Owner choices kept on this computer only: never synchronized, exported or read by the Worker. */
const LOCAL_SETTINGS_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_local_settings(
 owner_id TEXT NOT NULL,
 key TEXT NOT NULL,
 value TEXT NOT NULL,
 updated_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id,key))`;

export class LocalDb {
  constructor(path) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Create the file private to the user before SQLite does.
      if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
      try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without modes */ }
    }
    this.path = path;
    this.raw = new DatabaseSync(path);
    // Several processes (one stdio server per assistant, plus the review command) share the file.
    this.raw.exec('PRAGMA busy_timeout=5000');
    if (path !== ':memory:') this.raw.exec('PRAGMA journal_mode=WAL');
    this.raw.exec('PRAGMA foreign_keys=ON');
    this.raw.function('memory_local_current', { deterministic: true }, (payload_json, now) => Number(isCurrent({ payload_json }, now)));
    this.raw.function('memory_local_targets', { deterministic: true }, relationTargets);
  }

  prepare(sql) {
    const db = this.raw;
    const make = (args = []) => {
      const direct = () => {
        const statement = db.prepare(sql);
        if (statement.columns().length) return { success: true, results: statement.all(...args), meta: { changes: 0 } };
        const result = statement.run(...args);
        return { success: true, results: [], meta: { changes: Number(result.changes) } };
      };
      return {
        bind: (...values) => make(values),
        async first() { return direct().results[0] ?? null; },
        async all() { return direct(); },
        async run() { return direct(); },
        direct
      };
    };
    return make();
  }

  async batch(statements) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = statements.map(statement => statement.direct());
      this.raw.exec('COMMIT');
      return out;
    } catch (error) { this.raw.exec('ROLLBACK'); throw error; }
  }

  async currentFactPage(owner, collection, now, limit) {
    return (await this.prepare(`SELECT f.*,v.payload_json,v.actor,v.recorded_at_ms FROM memory_facts f
      JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
      WHERE f.owner_id=? AND f.collection_id=? AND f.deleted=0 AND memory_local_current(v.payload_json,?)
      ORDER BY f.id LIMIT ?`).bind(owner, collection, now, limit).all()).results;
  }

  /** One fresh canonical snapshot: only displayed heads, their targets, and inbound conflict sources. */
  async currentTrustRows(owner, collection, ids, targetIds, now) {
    return (await this.prepare(`WITH wanted(id) AS (SELECT value FROM json_each(?3)),
      displayed AS MATERIALIZED (
        SELECT v.payload_json FROM wanted w CROSS JOIN memory_facts f ON f.owner_id=?1 AND f.collection_id=?2 AND f.id=w.id
        CROSS JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
        WHERE f.deleted=0
      ),
      relevant(id) AS (
        SELECT id FROM wanted
        UNION SELECT value FROM json_each(?5)
        UNION SELECT target.value FROM displayed d, json_each(memory_local_targets(d.payload_json,?2,0)) target
        UNION SELECT f.id FROM memory_facts f
          JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
          JOIN json_each(memory_local_targets(v.payload_json,?2,1)) target
          WHERE f.owner_id=?1 AND f.collection_id=?2 AND f.deleted=0 AND target.value IN (SELECT id FROM wanted)
      )
      SELECT f.id,f.version,f.collection_id,v.payload_json FROM relevant r
      CROSS JOIN memory_facts f ON f.owner_id=?1 AND f.collection_id=?2 AND f.id=r.id
      CROSS JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
      WHERE f.deleted=0 AND memory_local_current(v.payload_json,?4)
      ORDER BY f.id`).bind(owner, collection, JSON.stringify(ids), now, JSON.stringify(targetIds)).all()).results;
  }

  /** SQLite snapshot for an epoch-fenced page of current MCP facts. */
  async readReceiptSnapshots(owner, collection, facts) {
    const rows = (await this.prepare(`WITH wanted AS (
      SELECT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS version FROM json_each(?3)
    )
    SELECT w.id,w.version,h.version AS head_version,h.deleted,v.operation AS version_op,
      v.actor AS version_actor,v.recorded_at_ms,v.payload_json,
      p.fact_id IS NOT NULL AS purged,
      r.request_id,r.digest,r.proposal_id,r.approval_id,r.operation,r.actor,r.committed_at_ms,
      a.seq,a.prev_hash,a.chain_hash,a.key_id,a.alg,a.signature_b64,a.signed_at_ms,
      k.public_key_jwk,k.revoked_at_ms AS key_revoked,
      kr.seq_revocation,kr.revoked_at_ms AS revocation_at,
      kt.cutoff_seq,kt.cutoff_hash,
      COALESCE(pr.chain_hash,pp.chain_hash) AS previous_hash,
      (SELECT MAX(n.version) FROM memory_receipts n WHERE n.owner_id=?1 AND n.collection_id=?2 AND n.fact_id=w.id) AS max_receipt,
      (SELECT MAX(n.version) FROM memory_versions n WHERE n.owner_id=?1 AND n.collection_id=?2 AND n.fact_id=w.id) AS max_version
    FROM wanted w
    LEFT JOIN memory_facts h ON h.owner_id=?1 AND h.collection_id=?2 AND h.id=w.id
    LEFT JOIN memory_versions v ON v.owner_id=?1 AND v.collection_id=?2 AND v.fact_id=w.id AND v.version=w.version
    LEFT JOIN memory_purges p ON p.owner_id=?1 AND p.collection_id=?2 AND p.fact_id=w.id
    LEFT JOIN memory_receipts r ON r.owner_id=?1 AND r.collection_id=?2 AND r.fact_id=w.id AND r.version=w.version
    LEFT JOIN memory_receipt_attestations a ON a.owner_id=?1 AND a.collection_id=?2 AND a.request_id=r.request_id
    LEFT JOIN memory_attestation_keys k ON k.owner_id=?1 AND k.key_id=a.key_id
    LEFT JOIN memory_attestation_key_revocations kr ON kr.owner_id=?1 AND kr.key_id=a.key_id
    LEFT JOIN memory_attestation_revocation_thresholds kt ON kt.owner_id=?1 AND kt.key_id=a.key_id AND kt.collection_id=?2 AND kr.seq_revocation=1
    LEFT JOIN memory_receipt_attestations pr ON pr.owner_id=?1 AND pr.collection_id=?2 AND pr.seq=a.seq-1
    LEFT JOIN memory_purge_attestations pp ON pp.owner_id=?1 AND pp.collection_id=?2 AND pp.seq=a.seq-1
    LIMIT ?4`)
      .bind(owner, collection, JSON.stringify(facts.map(f => [f.id, f.version])), facts.length + 1).all()).results;
    const byId = new Map(rows.map(row => [row.id, row]));
    // A damaged/ambiguous ledger must not silently pick between duplicate receipts.
    if (rows.length !== facts.length || byId.size !== facts.length) throw new Error('AMBIGUOUS_READ_SNAPSHOT');
    const publicKeys = new Map(), fingerprints = new Map();
    return {
      byId,
      async verify(row) {
        // Same identifier/version checks as the point verifier, even for
        // malformed head rows written outside the ledger.
        identifier(owner); identifier(collection); identifier(row.id);
        if (!Number.isSafeInteger(row.version) || row.version < 1) throw new MemoryError('INVALID_VERSION');
        if (row.request_id === null) return { status: 'tampered', reason: 'UNATTESTED_HEAD' };
        if (row.seq === null) return { status: 'unsigned', reason: 'UNSIGNED_RECEIPT' };
        const { id, version, request_id, digest, proposal_id, approval_id, operation, actor, committed_at_ms,
          seq, prev_hash, chain_hash, key_id, alg, signature_b64, signed_at_ms, public_key_jwk } = row;
        return verifyReceiptSnapshot({
          owner, version, includePayload: true, publicKeys, fingerprints,
          receipt: { owner_id: owner, collection_id: collection, fact_id: id, version, request_id, digest, proposal_id, approval_id, operation, actor, committed_at_ms },
          att: { seq, prev_hash, chain_hash, key_id, alg, signature_b64, signed_at_ms },
          key: public_key_jwk === null ? null : { key_id, public_key_jwk, revoked_at_ms: row.key_revoked },
          vrow: { operation: row.version_op, actor: row.version_actor, recorded_at_ms: row.recorded_at_ms, payload_json: row.payload_json },
          prevChain: seq > 1 ? row.previous_hash : GENESIS_HASH,
          revocation: row.seq_revocation === null ? null : { seq_revocation: row.seq_revocation, revoked_at_ms: row.revocation_at },
          threshold: row.cutoff_seq === null ? null : { cutoff_seq: row.cutoff_seq, cutoff_hash: row.cutoff_hash },
          readHead: () => ({ maxVersion: row.max_receipt, headVersion: row.head_version })
        });
      }
    };
  }

  async init() {
    for (const sql of [...SCHEMA, ...LEXICAL_SCHEMA, ...RETENTION_SCHEMA, ...ATTESTATION_SCHEMA, ...LOCAL_VECTOR_SCHEMA, LOCAL_USAGE_SCHEMA, LOCAL_SIGNING_TRACE_SCHEMA, LOCAL_PROPOSAL_OUTCOMES_SCHEMA, LOCAL_SETTINGS_SCHEMA]) await this.prepare(sql).run();
    // Databases created by 0.8.0 keep the old fixed guard (>=200) because CREATE TRIGGER IF NOT EXISTS preserves it.
    // Replace it atomically so there is never a window without a commit guard.
    const guard = this.raw.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memory_commit_guard'").get();
    if (guard && !String(guard.sql).includes('memory_collection_settings')) {
      const newGuard = SCHEMA.find(sql => /CREATE TRIGGER IF NOT EXISTS memory_commit_guard\b/.test(sql));
      if (newGuard) await this.batch([
        // 0.8 purges redacted the digest but retained the receipt actor. Finish
        // that redaction once, in the same transaction as the guard upgrade.
        // Recheck the guard under the write lock in case another opener won.
        this.prepare(`UPDATE memory_receipts AS r SET actor='purged'
          WHERE r.digest='purged' AND r.actor!='purged'
          AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger'
            AND name='memory_commit_guard' AND sql LIKE '%>=200 THEN RAISE%'
            AND sql NOT LIKE '%memory_collection_settings%')
          AND EXISTS (SELECT 1 FROM memory_purges t JOIN memory_facts f
            ON f.owner_id=t.owner_id AND f.collection_id=t.collection_id AND f.id=t.fact_id
            WHERE t.owner_id=r.owner_id AND t.collection_id=r.collection_id AND t.fact_id=r.fact_id
            AND f.deleted=1 AND f.version=t.last_version AND r.version<=t.last_version)
          AND NOT EXISTS (SELECT 1 FROM memory_versions v WHERE v.owner_id=r.owner_id
            AND v.collection_id=r.collection_id AND v.fact_id=r.fact_id)
          AND NOT EXISTS (SELECT 1 FROM memory_receipt_attestations a WHERE a.owner_id=r.owner_id
            AND a.collection_id=r.collection_id AND a.request_id=r.request_id)
          AND NOT EXISTS (SELECT 1 FROM memory_purge_attestations a WHERE a.owner_id=r.owner_id
            AND a.collection_id=r.collection_id AND a.fact_id=r.fact_id)`),
        this.prepare('DROP TRIGGER memory_commit_guard'),
        this.prepare(newGuard)
      ]);
    }
    // Backfill only when installing the local triggers. Opening an existing file
    // must not finish another process's running leases or cancel queued retries.
    if (!this.raw.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='local_job_done'").get()) {
      await this.batch([
        this.prepare("UPDATE memory_facts SET indexed_version=version WHERE indexed_version!=version"),
        this.prepare("UPDATE memory_index_jobs SET state='done' WHERE state='pending' AND attempts=0 AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='local_job_done')"),
        ...LOCAL_SCHEMA.map(sql => this.prepare(sql))
      ]);
    }
    // Existing local stores already have the triggers, but may predate the lookup index.
    await this.prepare(LOCAL_RECEIPT_INDEX).run();
    return this;
  }

  close() { this.raw.close(); }
}

export async function openLocalDb(path = defaultDatabasePath()) {
  return new LocalDb(path).init();
}

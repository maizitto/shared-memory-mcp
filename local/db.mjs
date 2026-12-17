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
import { LOCAL_USAGE_SCHEMA } from './usage.mjs';
import { identifier, MemoryError } from '../src/memory/ledger.mjs';

/**
 * Local search reads the live facts, so there is no derived index to wait for. These triggers mark each committed
 * version as indexed (and its job done); otherwise every fact would report index_status "pending" for ever.
 * Local only: the cloud schema and the generated migrations are untouched.
 */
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

export function defaultDatabasePath(env = process.env) {
  if (env.SHARED_MEMORY_DB) return env.SHARED_MEMORY_DB;
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'memory.db');
}

export function defaultKeysDir(env = process.env) {
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'keys');
}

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

  async init() {
    for (const sql of [...SCHEMA, ...LEXICAL_SCHEMA, ...RETENTION_SCHEMA, ...ATTESTATION_SCHEMA, ...LOCAL_VECTOR_SCHEMA, LOCAL_USAGE_SCHEMA]) await this.prepare(sql).run();
    // Databases created by 0.8.0 keep the old fixed guard (>=200) because CREATE TRIGGER IF NOT EXISTS preserves it.
    // Replace it atomically so there is never a window without a commit guard.
    const guard = this.raw.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memory_commit_guard'").get();
    if (guard && !String(guard.sql).includes('memory_collection_settings')) {
      const newGuard = SCHEMA.find(sql => /CREATE TRIGGER IF NOT EXISTS memory_commit_guard\b/.test(sql));
      if (newGuard) await this.batch([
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
    return this;
  }

  close() { this.raw.close(); }
}

export async function openLocalDb(path = defaultDatabasePath()) {
  return new LocalDb(path).init();
}

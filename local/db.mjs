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
 UPDATE memory_facts SET indexed_version=NEW.version WHERE owner_id=NEW.owner_id AND collection_id=NEW.collection_id AND id=NEW.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS local_job_done AFTER INSERT ON memory_index_jobs BEGIN
 UPDATE memory_index_jobs SET state='done' WHERE rowid=NEW.rowid;
END`
];

export const DEFAULT_COLLECTION = 'shared';
export const LOCAL_OWNER = 'local-owner';

export function defaultDatabasePath(env = process.env) {
  if (env.SHARED_MEMORY_DB) return env.SHARED_MEMORY_DB;
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'memory.db');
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
    for (const sql of [...SCHEMA, ...LEXICAL_SCHEMA, ...RETENTION_SCHEMA, ...LOCAL_SCHEMA]) await this.prepare(sql).run();
    // Files written before these triggers existed.
    await this.prepare("UPDATE memory_facts SET indexed_version=version WHERE indexed_version!=version").run();
    await this.prepare("UPDATE memory_index_jobs SET state='done' WHERE state!='done'").run();
    return this;
  }

  close() { this.raw.close(); }
}

export async function openLocalDb(path = defaultDatabasePath()) {
  return new LocalDb(path).init();
}

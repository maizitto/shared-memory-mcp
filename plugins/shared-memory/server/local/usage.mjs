/**
 * Local-only usage telemetry and dead-memory detection.
 * Never imported by the public Worker and never synchronized across devices.
 */
import { MemoryError, identifier } from '../src/memory/ledger.mjs';

export const LOCAL_USAGE_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_local_usage(
 owner_id TEXT NOT NULL,
 collection_id TEXT NOT NULL,
 fact_id TEXT NOT NULL,
 read_count INTEGER NOT NULL DEFAULT 0,
 search_hit_count INTEGER NOT NULL DEFAULT 0,
 last_accessed_ms INTEGER,
 PRIMARY KEY(owner_id, collection_id, fact_id))`;

const DAY_MS = 86400000;
const fail = code => { throw new MemoryError(code); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => { try { return identifier(value); } catch { fail('INVALID_IDENTIFIER'); } };
const validNow = value => { if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENTS'); return value; };

export async function installLocalUsageSchema(db) {
  await db.prepare(LOCAL_USAGE_SCHEMA).run();
  return db;
}

function keys(args) {
  if (!isObject(args)) fail('INVALID_ARGUMENTS');
  return { owner_id: id(args.owner_id), collection_id: id(args.collection_id) };
}

export async function recordFactRead(db, args) {
  if (!isObject(args)) fail('INVALID_ARGUMENTS');
  const { owner_id: owner, collection_id: collection } = keys(args);
  const factId = id(args.fact_id);
  const now = validNow(args.now ?? Date.now());
  await db.prepare(`INSERT INTO memory_local_usage(owner_id,collection_id,fact_id,read_count,search_hit_count,last_accessed_ms)
    VALUES(?,?,?,1,0,?)
    ON CONFLICT(owner_id,collection_id,fact_id) DO UPDATE SET
      read_count=read_count+1, last_accessed_ms=excluded.last_accessed_ms`)
    .bind(owner, collection, factId, now).run();
  const row = await db.prepare(`SELECT owner_id,collection_id,fact_id,read_count,search_hit_count,last_accessed_ms
    FROM memory_local_usage WHERE owner_id=? AND collection_id=? AND fact_id=?`).bind(owner, collection, factId).first();
  return row;
}

export async function recordSearchHits(db, args) {
  if (!isObject(args)) fail('INVALID_ARGUMENTS');
  const { owner_id: owner, collection_id: collection } = keys(args);
  const now = validNow(args.now ?? Date.now());
  if (!Array.isArray(args.fact_ids)) fail('INVALID_ARGUMENTS');
  if (args.fact_ids.length > 200) fail('INVALID_ARGUMENTS');
  const unique = [...new Set(args.fact_ids.map(id))];
  if (unique.length) {
    await db.batch(unique.map(factId => db.prepare(`INSERT INTO memory_local_usage(owner_id,collection_id,fact_id,read_count,search_hit_count,last_accessed_ms)
      VALUES(?,?,?,0,1,?)
      ON CONFLICT(owner_id,collection_id,fact_id) DO UPDATE SET
        search_hit_count=search_hit_count+1, last_accessed_ms=excluded.last_accessed_ms`)
      .bind(owner, collection, factId, now)));
  }
  return { recorded: unique.length };
}

export async function getUsageReport(db, args) {
  if (!isObject(args)) fail('INVALID_ARGUMENTS');
  const { owner_id: owner, collection_id: collection } = keys(args);
  const now = validNow(args.now ?? Date.now());
  const unusedDays = args.unusedDays ?? 90;
  if (!Number.isSafeInteger(unusedDays) || unusedDays < 1) fail('INVALID_ARGUMENTS');
  if (!Array.isArray(args.currentRows)) fail('INVALID_ARGUMENTS');

  const factIds = [...new Set(args.currentRows.map(row => id(isObject(row) ? row.id : row)))].sort();
  const recordedAt = new Map();
  for (const row of args.currentRows) {
    if (isObject(row) && Number.isSafeInteger(row.recorded_at_ms)) recordedAt.set(row.id, row.recorded_at_ms);
  }

  const usageRows = (await db.prepare(`SELECT fact_id,read_count,search_hit_count,last_accessed_ms
    FROM memory_local_usage WHERE owner_id=? AND collection_id=?`).bind(owner, collection).all()).results ?? [];
  const usage = new Map(usageRows.map(row => [row.fact_id, row]));

  const neverAccessed = [];
  const coldFacts = [];
  const accessed = [];
  const cutoff = now - unusedDays * DAY_MS;
  let accessedFacts = 0;

  for (const factId of factIds) {
    const row = usage.get(factId);
    const readCount = row?.read_count ?? 0;
    const searchHits = row?.search_hit_count ?? 0;
    const last = row?.last_accessed_ms ?? null;
    const wasAccessed = readCount > 0 || searchHits > 0 || last !== null;
    if (!wasAccessed) {
      neverAccessed.push(factId);
      const baseline = recordedAt.get(factId) ?? null;
      if (baseline === null || baseline <= cutoff) coldFacts.push(factId);
    } else {
      accessedFacts++;
      accessed.push({ fact_id: factId, read_count: readCount, search_hit_count: searchHits, last_accessed_ms: last });
      if (last === null || last <= cutoff) coldFacts.push(factId);
    }
  }

  accessed.sort((a, b) =>
    (b.read_count + b.search_hit_count) - (a.read_count + a.search_hit_count) ||
    (b.last_accessed_ms ?? 0) - (a.last_accessed_ms ?? 0) ||
    (a.fact_id < b.fact_id ? -1 : a.fact_id > b.fact_id ? 1 : 0));

  return {
    total_facts: factIds.length,
    accessed_facts: accessedFacts,
    never_accessed: neverAccessed,
    cold_facts: coldFacts,
    top_accessed: accessed.slice(0, 10),
  };
}

export async function purgeUsageForFact(db, args) {
  if (!isObject(args)) fail('INVALID_ARGUMENTS');
  const { owner_id: owner, collection_id: collection } = keys(args);
  const factId = id(args.fact_id);
  const result = await db.prepare('DELETE FROM memory_local_usage WHERE owner_id=? AND collection_id=? AND fact_id=?')
    .bind(owner, collection, factId).run();
  return { fact_id: factId, deleted: (result?.meta?.changes ?? 0) > 0 };
}

/**
 * Pure bitemporal (as_of) reads over the existing ledger tables.
 * Transaction time comes from memory_versions.recorded_at_ms, validity time from the payload.
 * Purged facts (memory_purges) never expose text, regardless of recorded_at.
 */
import { MemoryError, authorize, identifier, strict } from './ledger.mjs';

const fail = code => { throw new MemoryError(code); };

/**
 * Logically deleted heads are hidden from every memory:read reader (same contract as get_fact).
 * Only an owner/reviewer holding memory:approve may ask for the history before a logical delete; a purge is never readable.
 */
function includeDeleted(principal, collection, value) {
 if (value === undefined || value === false) return false;
 if (value !== true) fail('INVALID_ARGUMENTS');
 authorize(principal, collection, 'memory:approve');
 return true;
}

/**
 * Same ISO 8601 rules as the ledger: date or date-time with Z/offset (zone-less read as UTC),
 * impossible dates refused. Returns canonical UTC ISO and epoch milliseconds.
 */
export function parseAsOfInstant(value, code = 'INVALID_TIME') {
 const bad = () => { throw new MemoryError(code); };
 const m = typeof value === 'string' && /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(value.trim());
 if (!m) bad();
 const [, y, mo, d, h = '00', mi = '00', sec = '00', frac = '', zone = 'Z'] = m;
 const parts = [+y, +mo - 1, +d, +h, +mi, +sec];
 const check = new Date(Date.UTC(...parts));
 if (check.getUTCFullYear() !== parts[0] || check.getUTCMonth() !== parts[1] || check.getUTCDate() !== parts[2] ||
  check.getUTCHours() !== parts[3] || check.getUTCMinutes() !== parts[4] || check.getUTCSeconds() !== parts[5]) bad();
 const offset = zone === 'Z' ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)));
 if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 14 || Number(zone.slice(-2)) > 59 || Math.abs(offset) > 14 * 60)) bad();
 const ms = Date.UTC(...parts, frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0) - offset * 60000;
 return { iso: new Date(ms).toISOString(), ms };
}

function recordedInstant(value) {
 if (value === undefined) {
  const ms = Date.now();
  return { iso: new Date(ms).toISOString(), ms };
 }
 return parseAsOfInstant(value);
}

function inValidity(payload, validAtMs) {
 const from = Date.parse(payload.valid_from);
 const expires = payload.expires_at ? Date.parse(payload.expires_at) : null;
 return from <= validAtMs && (expires === null || expires > validAtMs);
}

function asOfFact(row, collection, payload, validAtIso, recordedAtIso, head) {
 return {
  id: row.fact_id,
  collection,
  version: row.version,
  content: payload.content,
  source: payload.source,
  observed_at: payload.observed_at,
  valid_from: payload.valid_from,
  expires_at: payload.expires_at ?? null,
  recorded_at_utc: new Date(row.recorded_at_ms).toISOString(),
  actor: row.actor,
  as_of: { valid_at: validAtIso, recorded_at: recordedAtIso },
  current_version: head?.version ?? null,
  deleted_now: head ? head.deleted === 1 : false
 };
}

export async function getFactAsOf(db, principal, args) {
 strict(args, ['collection', 'id', 'valid_at', 'recorded_at', 'include_deleted'], ['collection', 'id', 'valid_at']);
 const [owner, collection] = authorize(principal, args.collection, 'memory:read');
 const withDeleted = includeDeleted(principal, collection, args.include_deleted);
 const id = identifier(args.id);
 const validAt = parseAsOfInstant(args.valid_at);
 const recordedAt = recordedInstant(args.recorded_at);
 // Purge tombstone, historical version and current head share one D1 transaction: a concurrent purge or commit cannot split the read.
 const snapshot = await db.batch([
  db.prepare('SELECT 1 AS purged FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, id),
  db.prepare(`SELECT fact_id,version,operation,payload_json,actor,recorded_at_ms
   FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND recorded_at_ms<=?
   ORDER BY version DESC LIMIT 1`).bind(owner, collection, id, recordedAt.ms),
  db.prepare('SELECT version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').bind(owner, collection, id),
 ]);
 const purged = snapshot[0]?.results?.[0] ?? null;
 if (purged) fail('NOT_FOUND');
 const row = snapshot[1]?.results?.[0] ?? null;
 if (!row || row.operation === 'delete') fail('NOT_FOUND');
 const head = snapshot[2]?.results?.[0] ?? null;
 if (head?.deleted === 1 && !withDeleted) fail('NOT_FOUND');
 const payload = JSON.parse(row.payload_json);
 if (!inValidity(payload, validAt.ms)) fail('NOT_CURRENT');
 return asOfFact(row, collection, payload, validAt.iso, recordedAt.iso, head);
}

export async function listFactsAsOf(db, principal, args) {
 strict(args, ['collection', 'valid_at', 'recorded_at', 'limit', 'include_deleted'], ['collection', 'valid_at']);
 const [owner, collection] = authorize(principal, args.collection, 'memory:read');
 const withDeleted = includeDeleted(principal, collection, args.include_deleted);
 const validAt = parseAsOfInstant(args.valid_at);
 const recordedAt = recordedInstant(args.recorded_at);
 const limit = args.limit ?? 50;
 if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail('INVALID_LIMIT');
 // Versions, purge tombstones and current heads are read in one D1 transaction (single atomic snapshot).
 const snapshot = await db.batch([
  db.prepare(`SELECT v.fact_id,v.version,v.operation,v.payload_json,v.actor,v.recorded_at_ms
   FROM memory_versions v
   WHERE v.owner_id=? AND v.collection_id=? AND v.recorded_at_ms<=?
   AND v.version=(SELECT MAX(v2.version) FROM memory_versions v2
    WHERE v2.owner_id=v.owner_id AND v2.collection_id=v.collection_id AND v2.fact_id=v.fact_id AND v2.recorded_at_ms<=?)
   AND NOT EXISTS(SELECT 1 FROM memory_purges p WHERE p.owner_id=v.owner_id AND p.collection_id=v.collection_id AND p.fact_id=v.fact_id)
   ORDER BY v.fact_id ASC`).bind(owner, collection, recordedAt.ms, recordedAt.ms),
  db.prepare('SELECT id,version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=?').bind(owner, collection),
 ]);
 const rows = snapshot[0]?.results ?? [];
 const heads = new Map((snapshot[1]?.results ?? []).map(r => [r.id, r]));
 const facts = [];
 for (const row of rows) {
  if (row.operation === 'delete') continue;
  if (!withDeleted && heads.get(row.fact_id)?.deleted === 1) continue;
  const payload = JSON.parse(row.payload_json);
  if (!inValidity(payload, validAt.ms)) continue;
  facts.push(asOfFact(row, collection, payload, validAt.iso, recordedAt.iso, heads.get(row.fact_id)));
 }
 return { collection, as_of: { valid_at: validAt.iso, recorded_at: recordedAt.iso }, facts: facts.slice(0, limit), has_more: facts.length > limit };
}

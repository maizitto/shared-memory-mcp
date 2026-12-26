/**
 * Local-only, minimal, non-sensitive trace of signing failures observed after a commit.
 * It records only identifiers, a reason code and a timestamp (never fact text, digests, paths or secrets).
 * Worker code never imports this module; the trace is never synchronized. Purge does not delete it.
 */
import { identifier } from '../src/memory/ledger.mjs';

export const LOCAL_SIGNING_TRACE_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_local_signing_failures(
 owner_id TEXT NOT NULL,
 collection_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 reference TEXT NOT NULL,
 reason_code TEXT NOT NULL,
 occurred_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id, collection_id, kind, reference))`;

export async function installLocalSigningTrace(db) {
  await db.prepare(LOCAL_SIGNING_TRACE_SCHEMA).run();
  return db;
}

const CODE = /^[A-Z0-9_]{1,64}$/;

/** Best effort: a trace write must never replace or hide the original signing error. */
export async function recordSigningFailure(db, { owner_id: owner, collection_id: collection, kind, reference, reason_code: reason, now = Date.now() } = {}) {
  try {
    if (!db || !['receipt', 'purge'].includes(kind)) return false;
    identifier(owner);
    identifier(collection);
    identifier(String(reference));
    if (!Number.isSafeInteger(now) || now < 0) return false;
    const code = typeof reason === 'string' && CODE.test(reason) ? reason : 'SIGNING_FAILED';
    await db.prepare(`INSERT INTO memory_local_signing_failures(owner_id,collection_id,kind,reference,reason_code,occurred_at_ms)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner_id,collection_id,kind,reference) DO UPDATE SET
        reason_code=excluded.reason_code, occurred_at_ms=excluded.occurred_at_ms`)
      .bind(owner, collection, kind, String(reference), code, now).run();
    return true;
  } catch { return false; }
}

/** Map of kind -> reference -> reason_code. Missing table on an older local file means no recorded failures. */
export async function loadSigningFailures(db, owner, collection) {
  const out = { receipt: new Map(), purge: new Map() };
  try {
    const rows = (await db.prepare(`SELECT kind,reference,reason_code FROM memory_local_signing_failures
      WHERE owner_id=? AND collection_id=?`).bind(owner, collection).all()).results ?? [];
    for (const row of rows) if (out[row.kind]) out[row.kind].set(row.reference, row.reason_code);
  } catch { /* older database or unavailable table: all untraced unsigned items stay unknown */ }
  return out;
}

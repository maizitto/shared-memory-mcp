/** One screen about the local memory file. Read-only. */
import { statSync } from 'node:fs';
import { DEFAULT_COLLECTION } from './db.mjs';
import { listPending } from './review.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { currentRows, isCurrent } from '../src/memory/ledger.mjs';

export async function status(db, collection = DEFAULT_COLLECTION) {
  const owner = ownerPrincipal({ collections: [collection] });
  const facts = (await currentRows(db, owner.owner_id, collection)).filter(row => isCurrent(row));
  const pending = await listPending(db, owner);
  let bytes = null;
  if (db.path !== ':memory:') try { bytes = statSync(db.path).size; } catch { /* file vanished */ }
  return { database: db.path, bytes, collection, facts: facts.length, capacity: 200, pending_proposals: pending.length,
    pending_blocked: pending.filter(p => p.problem).length,
    oldest_pending_expires_at: pending.length ? new Date(Math.min(...pending.map(p => p.expires_at_ms))).toISOString() : null,
    node: process.version };
}

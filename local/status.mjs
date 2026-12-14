/** One screen about the local memory file. Read-only. */
import { statSync } from 'node:fs';
import { DEFAULT_COLLECTION, parseOwnerCollections } from './db.mjs';
import { listPending } from './review.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { currentRows, isCurrent } from '../src/memory/ledger.mjs';

export async function status(db, collectionOrList = DEFAULT_COLLECTION) {
  const cols = parseOwnerCollections(collectionOrList);
  const owner = ownerPrincipal({ collections: cols });
  const perCol = [];
  let totalFacts = 0;
  for (const col of cols) {
    const facts = (await currentRows(db, owner.owner_id, col)).filter(row => isCurrent(row));
    totalFacts += facts.length;
    perCol.push({ collection: col, facts: facts.length, capacity: 200 });
  }
  const pending = await listPending(db, owner);
  let bytes = null;
  if (db.path !== ':memory:') try { bytes = statSync(db.path).size; } catch { /* file vanished */ }
  return { database: db.path, bytes, collection: cols[0], collections: perCol, facts: totalFacts, capacity: 200 * cols.length,
    pending_proposals: pending.length, pending_blocked: pending.filter(p => p.problem).length,
    oldest_pending_expires_at: pending.length ? new Date(Math.min(...pending.map(p => p.expires_at_ms))).toISOString() : null,
    node: process.version };
}

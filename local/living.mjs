/** Owner CLI helpers for living memory: doctor report text, relative --since, context. Read-only. */
import { currentRows } from '../src/memory/ledger.mjs';
import { diagnoseCollection, DEFAULT_STALE_DAYS, DEFAULT_EXPIRING_DAYS } from '../src/memory/living.mjs';
import { getMemoryChanges } from '../src/memory/changes.mjs';
import { buildMemoryContext, DEFAULT_BUDGET_TOKENS } from '../src/memory/context.mjs';
import { createLocalContext } from './runtime.mjs';
import { sanitize } from './review.mjs';

/** `--since` as typed: an ISO date/date-time, or a relative age such as 90m, 24h, 7d. */
export function resolveSince(text, now = Date.now()) {
  const m = /^(\d{1,4})([mhd])$/.exec(String(text).trim());
  if (!m) return String(text).trim();
  return new Date(now - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2]]).toISOString();
}

/** Only SELECTs: facts, versions, proposals and receipts are not modified. */
export async function runDoctor(db, principal, collections, { staleDays = DEFAULT_STALE_DAYS, expiringDays = DEFAULT_EXPIRING_DAYS, now = Date.now() } = {}) {
  const reports = [];
  for (const col of collections) {
    const [owner] = [principal.owner_id];
    reports.push(diagnoseCollection(col, await currentRows(db, owner, col), { now, staleDays, expiringDays }));
  }
  return reports;
}

export function doctorText(reports) {
  const out = [];
  for (const r of reports) {
    const s = r.summary, total = Object.values(s).reduce((a, b) => a + b, 0);
    out.push(`collection ${sanitize(r.collection)}: ${r.facts_checked} fact(s) checked, ${total ? `${total} finding(s)` : 'no findings'}`);
    const pair = x => `${sanitize(x.a.id)} (v${x.a.version}) ~ ${sanitize(x.b.id)} (v${x.b.version})`;
    for (const d of r.duplicates) out.push(`  duplicate [${d.relation}, ${d.similarity}] ${pair(d)}`);
    for (const c of r.conflicts) out.push(`  possible conflict [${c.similarity}] ${pair(c)}: ${c.reasons.map(sanitize).join('; ')}`);
    for (const x of r.obsolescence.expired) out.push(`  expired ${sanitize(x.id)} (v${x.version}) ${x.days_ago} day(s) ago`);
    for (const x of r.obsolescence.expiring_soon) out.push(`  expiring ${sanitize(x.id)} (v${x.version}) in ${x.days_left} day(s)`);
    for (const x of r.obsolescence.not_yet_valid) out.push(`  not yet valid ${sanitize(x.id)} (v${x.version}) from ${sanitize(x.valid_from)}`);
    for (const x of r.obsolescence.possibly_stale) out.push(`  possibly stale ${sanitize(x.id)} (v${x.version}) last confirmed ${x.days_old} day(s) ago`);
  }
  out.push('', 'Read-only: nothing was changed. These are lexical hints (paraphrases and other languages are not compared); the owner decides.');
  return out.join('\n');
}

/** Changes for the owner terminal. `cursor` selects its own collection; otherwise `since` runs on each collection. */
export async function runChanges(db, principal, collections, { since, cursor, limit } = {}) {
  const results = [];
  if (cursor) {
    let col;
    try { col = JSON.parse(Buffer.from(cursor.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8')).c; } catch { /* handled below */ }
    results.push(await getMemoryChanges(db, principal, { collection: col ?? collections[0], cursor, ...(limit && { limit }) }));
  } else for (const col of collections) results.push(await getMemoryChanges(db, principal, { collection: col, ...(since && { since: resolveSince(since) }), ...(limit && { limit }) }));
  return results;
}

export function changesText(results) {
  const out = [];
  for (const r of results) {
    out.push(`collection ${sanitize(r.collection)} (${r.mode}): ${r.changes.length} change(s)${r.has_more ? ', more available' : ''}`);
    for (const c of r.changes) {
      if (c.content !== undefined) out.push(`  ${c.change} ${sanitize(c.id)} (v${c.version})\n    ${sanitize(c.content).replace(/\n/g, '\n    ')}\n    source: ${sanitize(c.source)}`);
      else out.push(`  ${c.change} ${sanitize(c.id)}${c.version ? ` (v${c.version})` : ''}${c.reason ? ` [${c.reason}]` : ''}`);
    }
    out.push(`  next cursor: ${r.next_cursor}`);
  }
  return out.join('\n');
}

export async function runContext(db, principal, collection, { topic = '', budget = DEFAULT_BUDGET_TOKENS, ...options } = {}) {
  const base = createLocalContext(db, { collections: [collection], ...options });
  return buildMemoryContext({ ...base, principal }, { collection, topic, budget });
}

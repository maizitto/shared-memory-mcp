/**
 * Incremental change feed for one collection, built only from existing ledger tables (no schema change).
 *
 * Position: the rowid of the newest memory_receipts row seen (`r`) and of memory_purges (`p`), both read inside this
 * collection; the position is always a rowid, never a timestamp. Rowids grow with commits (writers are serialized),
 * unlike timestamps that can tie or arrive out of order.
 *
 * Cursor: a normal cursor is {v,c,r,p,a}. `since` starts a first sync that may span several pages; its cursor adds `s`
 * (since in ms), `hr`/`hp` (high-water rowids of receipts and purges fixed on the first call) and `h` (anchor of
 * (hr,hp) bound to s). Every page keeps the since filter until all receipts and purges up to hr/hp are exhausted; the
 * last page returns a normal cursor {r:hr,p:hp}, so commits after hr arrive unfiltered in mode 'cursor' on the next
 * call. The anchor `a` hashes the receipt request_id at r and the purge fact_id at p (and `h` the rows at hr/hp): it
 * detects a cursor from another collection/ledger, rowids beyond the head, or missing/different rows at those
 * positions. LIMITS: it cannot detect an identical restore or a history that diverges after r with the same prefix,
 * rewrites of rows at other positions, or a ledger rebuilt with the same request_ids. After any restore, take a new
 * baseline and re-read the facts you rely on.
 *
 * Read order: heads, anchors, receipts/purges, next_cursor, then one batched hydrate query (chunks of 90 ids) as the
 * last read, so the canonical current head wins over any commit during the call. A page costs a fixed handful of
 * statements regardless of limit, below the D1 Free 50-query budget.
 *
 * One entry per fact, hydrated from the CURRENT head after all queries:
 *  - current fact: full text and metadata;
 *  - deleted or purged fact: tombstone {id, version, change:'deleted'}, never any text (a logical delete keeps old
 *    payloads for audit, so the version join is never taken when f.deleted is not 0);
 *  - expired or not yet valid fact: {change:'inactive', reason}, no text.
 */
import { MemoryError, authorize, strict, hash, factView, isCurrent } from './ledger.mjs';

export const CHANGES_DEFAULT_LIMIT = 20, CHANGES_MAX_LIMIT = 50;
const fail = code => { throw new MemoryError(code); };
const enc = value => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function dec(text) {
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    const v = JSON.parse(new TextDecoder().decode(bytes));
    if (v && v.v === 1 && typeof v.c === 'string' && Number.isSafeInteger(v.r) && v.r >= 0 && Number.isSafeInteger(v.p) && v.p >= 0 && typeof v.a === 'string') {
      const opt = ['s', 'hr', 'hp', 'h'];
      const present = opt.filter(k => v[k] !== undefined);
      if (!present.length) return v;
      if (present.length === opt.length && Number.isSafeInteger(v.s) && v.s >= 0
        && Number.isSafeInteger(v.hr) && v.hr >= 0 && Number.isSafeInteger(v.hp) && v.hp >= 0
        && typeof v.h === 'string' && v.r <= v.hr && v.p <= v.hp) return v;
    }
  } catch { /* fall through */ }
  return fail('INVALID_CURSOR');
}
/** Time bound as the owner types it: ISO date or date-time. Returns ms. */
function sinceMs(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const m = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)?)?$/.exec(text);
  const t = m ? Date.parse(text.length > 10 && !m[1] ? text.replace(' ', 'T') + 'Z' : text.replace(' ', 'T')) : NaN;
  return Number.isFinite(t) ? t : fail('INVALID_SINCE');
}
async function purgesTable(db, sql, binds) {
  try { return (await db.prepare(sql).bind(...binds).all()).results ?? []; }
  catch (error) { if (/no such table/i.test(String(error?.message ?? error))) return []; throw error; } // ledger without retention table
}
const headReceipt = async (db, owner, col) => (await db.prepare('SELECT MAX(rowid) AS r FROM memory_receipts WHERE owner_id=? AND collection_id=?').bind(owner, col).first())?.r ?? 0;
const headPurge = async (db, owner, col) => (await purgesTable(db, 'SELECT MAX(rowid) AS p FROM memory_purges WHERE owner_id=? AND collection_id=?', [owner, col]))[0]?.p ?? 0;
/** Anchor of the rows at positions (r,p); `since` optionally binds the fixed since timestamp of a multi-page sync. */
async function anchor(db, owner, col, r, p, since = null) {
  const rr = r ? await db.prepare('SELECT request_id FROM memory_receipts WHERE rowid=? AND owner_id=? AND collection_id=?').bind(r, owner, col).first() : null;
  const pp = p ? (await purgesTable(db, 'SELECT fact_id FROM memory_purges WHERE rowid=? AND owner_id=? AND collection_id=?', [p, owner, col]))[0] : null;
  if ((r && !rr) || (p && !pp)) return null;
  const base = `${rr?.request_id ?? ''}|${pp?.fact_id ?? ''}`;
  return (await hash(since === null ? base : `${base}|${since}`)).slice(0, 16);
}
const cursorFor = async (db, owner, col, r, p, sync = null) => {
  const a = await anchor(db, owner, col, r, p);
  return enc(sync ? { v: 1, c: col, r, p, a, s: sync.s, hr: sync.hr, hp: sync.hp, h: sync.h } : { v: 1, c: col, r, p, a });
};

const HYDRATE_CHUNK = 90;
async function hydrate(db, owner, col, entries, now) {
  const rows = new Map();
  const ids = [...entries.keys()];
  for (let i = 0; i < ids.length; i += HYDRATE_CHUNK) {
    const chunk = ids.slice(i, i + HYDRATE_CHUNK);
    // One canonical query per chunk; the version join is off for deleted facts (never read their payloads).
    const result = (await db.prepare(`SELECT f.*,v.payload_json,v.actor,v.recorded_at_ms FROM memory_facts f
     LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version AND f.deleted=0
     WHERE f.owner_id=? AND f.collection_id=? AND f.id IN (${chunk.map(() => '?').join(',')})`).bind(owner, col, ...chunk).all()).results ?? [];
    for (const row of result) rows.set(row.id, row);
  }
  const out = [];
  for (const [id, firstVersion] of entries) {
    const row = rows.get(id);
    if (!row || row.deleted || row.payload_json == null) { out.push({ id, change: 'deleted', version: row?.version ?? null }); continue; }
    if (!isCurrent(row, now)) {
      const p = JSON.parse(row.payload_json);
      out.push({ id, change: 'inactive', version: row.version, reason: Date.parse(p.valid_from) > now ? 'not_yet_valid' : 'expired' });
      continue;
    }
    const v = factView(row);
    out.push({ id, change: firstVersion === 1 ? 'created' : 'updated', version: v.version, content: v.content, source: v.source, observed_at: v.observed_at,
      valid_from: v.valid_from, expires_at: v.expires_at, recorded_at_utc: v.recorded_at_utc, actor: v.actor });
  }
  return out;
}

export async function getMemoryChanges(db, principal, args, now = Date.now()) {
  strict(args, ['collection', 'cursor', 'since', 'limit'], ['collection']);
  const [owner, col] = authorize(principal, args.collection, 'memory:read');
  const limit = args.limit ?? CHANGES_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > CHANGES_MAX_LIMIT) fail('INVALID_LIMIT');
  if (args.cursor !== undefined && args.since !== undefined) fail('INVALID_ARGUMENTS');
  // Heads first: everything above them is left for the next call, so a commit during this call is never skipped.
  const headR = await headReceipt(db, owner, col), headP = await headPurge(db, owner, col);
  const note = 'Changes are read from the ledger; deleted facts return no text. Expiry by the passage of time is not a change: use valid_from/expires_at. Re-read a fact with get_fact before relying on it.';
  const base = { collection: col, consistency: 'live', note };
  if (args.cursor === undefined && args.since === undefined) {
    return { ...base, mode: 'baseline', changes: [], has_more: false, next_cursor: await cursorFor(db, owner, col, headR, headP),
      hint: 'Baseline only: no changes returned. Read the facts you need with list_facts or search_facts, then call again with next_cursor.' };
  }
  let r = 0, p = 0, since = null, mode = 'since', hr = headR, hp = headP, h = null;
  if (args.cursor !== undefined) {
    if (typeof args.cursor !== 'string' || args.cursor.length > 600) fail('INVALID_CURSOR');
    const c = dec(args.cursor);
    if (c.c !== col) fail('INVALID_CURSOR');
    if (c.s !== undefined) {
      if (c.hr > headR || c.hp > headP) fail('INVALID_CURSOR');
      if (c.a !== await anchor(db, owner, col, c.r, c.p)) fail('INVALID_CURSOR');
      if (c.h !== await anchor(db, owner, col, c.hr, c.hp, c.s)) fail('INVALID_CURSOR');
      r = c.r; p = c.p; since = c.s; hr = c.hr; hp = c.hp; h = c.h; mode = 'since';
    } else {
      if (c.r > headR || c.p > headP || c.a !== await anchor(db, owner, col, c.r, c.p)) fail('INVALID_CURSOR');
      r = c.r; p = c.p; mode = 'cursor';
    }
  } else {
    since = sinceMs(args.since);
    h = await anchor(db, owner, col, hr, hp, since);
  }
  const limitR = since === null ? headR : hr, limitP = since === null ? headP : hp;
  // In a since sync the filter on committed_at_ms applies to every page; position remains the rowid.
  const receipts = (await db.prepare(`SELECT fact_id,MAX(rowid) AS seq,MIN(version) AS first_version FROM memory_receipts
   WHERE owner_id=? AND collection_id=? AND rowid>? AND rowid<=?${since === null ? '' : ' AND committed_at_ms>=?'} GROUP BY fact_id ORDER BY seq LIMIT ?`)
    .bind(owner, col, r, limitR, ...(since === null ? [] : [since]), limit + 1).all()).results ?? [];
  const takenReceipts = receipts.slice(0, limit), moreReceipts = receipts.length > limit;
  const entries = new Map(takenReceipts.map(x => [x.fact_id, x.first_version]));
  let nextR = moreReceipts ? takenReceipts.at(-1).seq : limitR, nextP = p, morePurges = false;
  if (!moreReceipts) {
    // Purges follow the receipts: they add no receipt, so a cursor past a fact's last receipt would never hear of them.
    const room = limit - entries.size;
    const purgeSql = `FROM memory_purges WHERE owner_id=? AND collection_id=? AND rowid>? AND rowid<=?${since === null ? '' : ' AND purged_at_ms>=?'}`;
    const purgeBinds = [owner, col, p, limitP, ...(since === null ? [] : [since])];
    const purges = room > 0 ? await purgesTable(db, `SELECT fact_id,rowid AS seq ${purgeSql} ORDER BY rowid LIMIT ?`, [...purgeBinds, room + 1]) : [];
    const takenPurges = purges.slice(0, Math.max(room, 0));
    morePurges = room <= 0 ? (await purgesTable(db, `SELECT 1 AS x ${purgeSql} LIMIT 1`, purgeBinds)).length > 0 : purges.length > room;
    for (const x of takenPurges) if (!entries.has(x.fact_id)) entries.set(x.fact_id, 0);
    nextP = morePurges ? (takenPurges.at(-1)?.seq ?? p) : limitP;
  }
  const hasMore = moreReceipts || morePurges;
  // Next cursor (anchors included) is computed before hydrating; hydrate is the last read of the call.
  const sync = since !== null && hasMore ? { s: since, hr, hp, h } : null;
  const next_cursor = await cursorFor(db, owner, col, nextR, nextP, sync);
  const changes = await hydrate(db, owner, col, entries, now);
  return { ...base, mode, changes, has_more: hasMore, next_cursor };
}

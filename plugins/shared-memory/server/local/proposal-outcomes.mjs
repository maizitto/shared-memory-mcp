/**
 * Local-only record of proposal rejections and owner edits, plus advisory checks against pending proposals.
 * Never imported by the public Worker, never synchronized across devices, and has no D1 migration.
 * Proposed text is never stored here: rejecting deletes text as before. Only a SHA-256 of normalized text
 * is stored for exact-match detection; a hash of short text can be guessed by someone who already has the DB file.
 */
import { MemoryError, hash, identifier } from '../src/memory/ledger.mjs';
import { cleanText } from '../src/memory/context.mjs';
import { features, relate } from '../src/memory/living.mjs';

export const MAX_REASON = 300;
export const OUTCOME_RETENTION_MS = 180 * 86400000;

export const LOCAL_PROPOSAL_OUTCOMES_SCHEMA = `CREATE TABLE IF NOT EXISTS memory_local_proposal_outcomes(
 owner_id TEXT NOT NULL,
 collection_id TEXT NOT NULL,
 proposal_id TEXT NOT NULL,
 fact_id TEXT NOT NULL,
 operation TEXT NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('rejected','edited')),
 saved_version INTEGER,
 text_key TEXT,
 reason TEXT,
 decided_at_ms INTEGER NOT NULL,
 PRIMARY KEY(owner_id, collection_id, proposal_id))`;

export async function installLocalProposalOutcomes(db) {
  await db.prepare(LOCAL_PROPOSAL_OUTCOMES_SCHEMA).run();
  return db;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validNow = value => Number.isSafeInteger(value) && value >= 0;

export function normalizeReason(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError('INVALID_REASON');
  const cleaned = cleanText(value.replace(/[\r\n\t]+/g, ' ')).trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_REASON) throw new MemoryError('INVALID_REASON');
  return cleaned;
}

const strictTextNorm = content => content.normalize('NFC').replace(/\s+/g, ' ').trim().replace(/\.+$/, '');

async function computeTextKey(owner, collection, command) {
  if (command?.operation !== 'put' || typeof command.content !== 'string') return null;
  return hash(JSON.stringify([owner, collection, strictTextNorm(command.content)]));
}

/**
 * Best effort: never throws. Also removes this owner's outcomes older than OUTCOME_RETENTION_MS.
 * Cleanup lives only on this write path so read-only surfaces (Studio's read fence) never write.
 */
export async function recordProposalOutcome(db, {
  owner_id: owner,
  collection_id: collection,
  proposal_id: proposalId,
  command,
  outcome,
  saved_version: savedVersion = null,
  reason = null,
  now = Date.now()
} = {}) {
  try {
    if (!db || !isObject(command)) return false;
    if (outcome !== 'rejected' && outcome !== 'edited') return false;
    if (command.operation !== 'put' && command.operation !== 'delete') return false;
    identifier(owner);
    identifier(collection);
    identifier(String(proposalId));
    identifier(command.fact_id);
    if (!validNow(now)) return false;
    const version = savedVersion === null || savedVersion === undefined ? null : savedVersion;
    if (version !== null && (!Number.isSafeInteger(version) || version < 1)) return false;
    const cleanReason = normalizeReason(reason);
    const textKey = await computeTextKey(owner, collection, command);
    const cutoff = now - OUTCOME_RETENTION_MS;
    await db.batch([
      db.prepare('DELETE FROM memory_local_proposal_outcomes WHERE owner_id=? AND decided_at_ms<?')
        .bind(owner, cutoff),
      db.prepare(`INSERT INTO memory_local_proposal_outcomes(owner_id,collection_id,proposal_id,fact_id,operation,outcome,saved_version,text_key,reason,decided_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(owner_id,collection_id,proposal_id) DO UPDATE SET
          fact_id=excluded.fact_id, operation=excluded.operation, outcome=excluded.outcome,
          saved_version=excluded.saved_version, text_key=excluded.text_key,
          reason=excluded.reason, decided_at_ms=excluded.decided_at_ms`)
        .bind(owner, collection, String(proposalId), command.fact_id, command.operation, outcome, version, textKey, cleanReason, now)
    ]);
    return true;
  } catch { return false; }
}

/**
 * Look up a recorded outcome, or report an unconsumed expired proposal row still waiting for cleanup.
 * Tolerates older databases without the outcomes table. Never writes.
 */
export async function proposalOutcome(db, owner, collection, proposalId, now = Date.now()) {
  try {
    if (!db || !validNow(now)) return null;
    identifier(owner);
    identifier(collection);
    identifier(String(proposalId));
  } catch { return null; }
  const cutoff = now - OUTCOME_RETENTION_MS;
  try {
    const row = await db.prepare(`SELECT fact_id,outcome,saved_version,reason,decided_at_ms
      FROM memory_local_proposal_outcomes WHERE owner_id=? AND collection_id=? AND proposal_id=? AND decided_at_ms>=?`)
      .bind(owner, collection, String(proposalId), cutoff).first();
    if (row) {
      return {
        outcome: row.outcome,
        fact_id: row.fact_id,
        ...(row.saved_version !== null && row.saved_version !== undefined && { saved_version: row.saved_version }),
        ...(row.reason !== null && row.reason !== undefined && { reason: row.reason }),
        decided_at: new Date(row.decided_at_ms).toISOString()
      };
    }
  } catch { /* older database or missing table: fall through to expired proposal check */ }
  try {
    const proposal = await db.prepare(`SELECT p.fact_id
      FROM memory_proposals p
      WHERE p.owner_id=? AND p.collection_id=? AND p.id=?
        AND p.status='pending' AND p.digest!='purged' AND p.expires_at_ms<=?
        AND NOT EXISTS (SELECT 1 FROM memory_approvals a WHERE a.proposal_id=p.id)`)
      .bind(owner, collection, String(proposalId), now).first();
    if (proposal) {
      return { outcome: 'expired', fact_id: proposal.fact_id };
    }
  } catch { /* unavailable table */ }
  return null;
}

/**
 * Most relevant earlier rejection within retention that has not been superseded by a later commit
 * for the rejected record's fact_id. Tolerates older databases without the outcomes table. Never writes.
 */
export async function priorRejection(db, owner, collection, command, now = Date.now()) {
  try {
    if (!db || !isObject(command) || !validNow(now)) return null;
    if (command.operation !== 'put' && command.operation !== 'delete') return null;
    identifier(owner);
    identifier(collection);
    identifier(command.fact_id);
    const cutoff = now - OUTCOME_RETENTION_MS;
    const format = (match, row) => ({
      match,
      fact_id: row.fact_id,
      rejected_at: new Date(row.decided_at_ms).toISOString(),
      ...(row.reason !== null && row.reason !== undefined && { reason: row.reason })
    });
    // Ignore a receipt whose version keeps the previous put's content unchanged (confirm or unchanged set).
    const staleGuard = `AND NOT EXISTS (
      SELECT 1 FROM memory_receipts r
      WHERE r.owner_id=o.owner_id AND r.collection_id=o.collection_id
        AND r.fact_id=o.fact_id AND r.committed_at_ms>o.decided_at_ms
        AND NOT (
          r.operation='put' AND r.version>1 AND EXISTS (
            SELECT 1 FROM memory_versions v
            JOIN memory_versions vp
              ON vp.owner_id=v.owner_id AND vp.collection_id=v.collection_id
             AND vp.fact_id=v.fact_id AND vp.version=v.version-1
            WHERE v.owner_id=r.owner_id AND v.collection_id=r.collection_id
              AND v.fact_id=r.fact_id AND v.version=r.version
              AND v.operation='put' AND vp.operation='put'
              AND json_type(v.payload_json,'$.content')='text'
              AND json_type(vp.payload_json,'$.content')='text'
              AND json_extract(v.payload_json,'$.content')=json_extract(vp.payload_json,'$.content')
          )
        ))`;
    if (command.operation === 'put') {
      const textKey = await computeTextKey(owner, collection, command);
      if (textKey !== null) {
        const byText = await db.prepare(`SELECT o.fact_id,o.reason,o.decided_at_ms
          FROM memory_local_proposal_outcomes o
          WHERE o.owner_id=? AND o.collection_id=? AND o.operation='put' AND o.outcome='rejected'
            AND o.text_key=? AND o.decided_at_ms>=? ${staleGuard}
          ORDER BY o.decided_at_ms DESC, o.proposal_id DESC LIMIT 1`)
          .bind(owner, collection, textKey, cutoff).first();
        if (byText) return format('same_text', byText);
      }
      const byId = await db.prepare(`SELECT o.fact_id,o.reason,o.decided_at_ms
        FROM memory_local_proposal_outcomes o
        WHERE o.owner_id=? AND o.collection_id=? AND o.operation='put' AND o.outcome='rejected'
          AND o.fact_id=? AND o.decided_at_ms>=? ${staleGuard}
        ORDER BY o.decided_at_ms DESC, o.proposal_id DESC LIMIT 1`)
        .bind(owner, collection, command.fact_id, cutoff).first();
      if (byId) return format('same_fact_id', byId);
      return null;
    }
    const byDelete = await db.prepare(`SELECT o.fact_id,o.reason,o.decided_at_ms
      FROM memory_local_proposal_outcomes o
      WHERE o.owner_id=? AND o.collection_id=? AND o.operation='delete' AND o.outcome='rejected'
        AND o.fact_id=? AND o.decided_at_ms>=? ${staleGuard}
      ORDER BY o.decided_at_ms DESC, o.proposal_id DESC LIMIT 1`)
      .bind(owner, collection, command.fact_id, cutoff).first();
    return byDelete ? format('same_deletion', byDelete) : null;
  } catch { return null; }
}

const MAX_TWIN_CANDIDATES = 200;

function twinRelation(queryFactId, queryFeatures, candidateFactId, candidateFeatures) {
  if (candidateFactId === queryFactId) return 'same_fact_id';
  if (!queryFeatures || !candidateFeatures) return null;
  const rel = relate(queryFeatures, candidateFeatures);
  return rel ? rel.relation : null;
}

// Keep same_fact_id first and every other relation together in newest-first read order,
// so filling the top results cannot reveal whether an older waiting proposal is identical.
const twinRank = relation => (relation === 'same_fact_id' ? 0 : 1);

function rankTwins(found, max) {
  found.sort((a, b) => twinRank(a.relation) - twinRank(b.relation));
  return found.slice(0, max);
}

// Match SQLite's ORDER BY created_at_ms DESC, id DESC so equal-rank ties stay in identical order.
function compareCandidatesDesc(a, b) {
  const ta = Number.isFinite(a.created_at_ms) ? a.created_at_ms : 0;
  const tb = Number.isFinite(b.created_at_ms) ? b.created_at_ms : 0;
  if (tb !== ta) return tb - ta;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

// The one definition of which waiting proposals are compared: newest first, per collection.
async function newestWaitingPuts(db, owner, collection, { now, exclude = null, limit }) {
  return (await db.prepare(`SELECT id,fact_id,payload_json,created_at_ms,expires_at_ms FROM memory_proposals
    WHERE owner_id=? AND collection_id=? AND status='pending' AND operation='put' AND expires_at_ms>?
      AND (? IS NULL OR id!=?)
    ORDER BY created_at_ms DESC, id DESC LIMIT ${limit}`)
    .bind(owner, collection, now, exclude, exclude).all()).results ?? [];
}

/**
 * Candidate rows for waitingTwinsBatch, one query per collection. One more than waitingTwins compares, because
 * it leaves out the proposal itself before applying its limit. Never writes.
 */
export async function waitingTwinCandidates(db, owner, collections, { now = Date.now() } = {}) {
  const candidates = [];
  for (const collection of new Set(collections)) {
    for (const row of await newestWaitingPuts(db, owner, collection, { now, limit: MAX_TWIN_CANDIDATES + 1 })) {
      candidates.push({ ...row, collection });
    }
  }
  return candidates;
}

/**
 * Other pending, unexpired put proposals in the same collection that share the fact_id or look similar.
 * Reads at most 200 (newest first). Never returns text, similarity numbers or relate() reasons,
 * because reasons can copy values from unapproved proposal text. Never writes.
 */
export async function waitingTwins(db, owner, collection, command, { excludeProposalId = null, now = Date.now(), max = 3 } = {}) {
  try {
    if (!db || !isObject(command) || command.operation !== 'put' || typeof command.content !== 'string') return [];
    if (!validNow(now) || !Number.isSafeInteger(max) || max <= 0) return [];
    identifier(owner);
    identifier(collection);
    identifier(command.fact_id);
    const exclude = excludeProposalId === undefined || excludeProposalId === null ? null : String(excludeProposalId);
    const rows = await newestWaitingPuts(db, owner, collection, { now, exclude, limit: MAX_TWIN_CANDIDATES });
    const mine = features(command.content);
    const found = [];
    for (const row of rows) {
      let other = null;
      if (row.fact_id !== command.fact_id) {
        let payload;
        try { payload = JSON.parse(row.payload_json); } catch { continue; }
        if (typeof payload?.content !== 'string') continue;
        other = features(payload.content);
      }
      const relation = twinRelation(command.fact_id, mine, row.fact_id, other);
      if (relation) found.push({ proposal_id: row.id, fact_id: row.fact_id, relation });
    }
    return rankTwins(found, max);
  } catch { return []; }
}

/**
 * Batch equivalent of waitingTwins for a list of pending items already in memory ({ id, collection, command,
 * created_at_ms?, expires_at_ms? }). Without `candidates` the items are compared with each other, so they must
 * include each collection's newest waiting puts; otherwise pass waitingTwinCandidates() rows. Computes features()
 * once per proposal, compares each unordered pair inside a collection at most once, skips expired rows, and
 * preserves waitingTwins ordering and max limit.
 */
export function waitingTwinsBatch(items, { now = Date.now(), max = 3, candidates = null } = {}) {
  const result = new Map();
  if (!Array.isArray(items) || !validNow(now) || !Number.isSafeInteger(max) || max <= 0) return result;
  const live = row => row.expires_at_ms === undefined || (Number.isFinite(row.expires_at_ms) && row.expires_at_ms > now);
  const byCollection = new Map();
  const entries = new Map();
  const add = (collection, entry) => {
    entries.set(entry.id, entry);
    const group = byCollection.get(collection);
    if (group) group.push(entry);
    else byCollection.set(collection, [entry]);
  };
  for (const item of items) {
    if (!isObject(item) || item.id === undefined || item.id === null) continue;
    if (!isObject(item.command) || item.command.operation !== 'put') continue;
    if (!live(item)) continue;
    let collection, factId;
    try {
      collection = identifier(item.collection);
      factId = identifier(item.command.fact_id);
    } catch { continue; }
    add(collection, {
      id: String(item.id),
      fact_id: factId,
      created_at_ms: item.created_at_ms,
      feat: typeof item.command.content === 'string' ? features(item.command.content) : null,
      shown: true,
      candidate: candidates === null
    });
  }
  for (const row of (candidates ?? []).filter(live)) {
    const known = entries.get(String(row.id));
    if (known) { known.candidate = true; continue; }
    // Like waitingTwins, a row with an unreadable payload still counts and can still share the fact_id.
    let content;
    try { content = JSON.parse(row.payload_json)?.content; } catch { content = undefined; }
    add(row.collection, {
      id: String(row.id),
      fact_id: row.fact_id,
      created_at_ms: row.created_at_ms,
      feat: typeof content === 'string' ? features(content) : null,
      shown: false,
      candidate: true
    });
  }
  for (const group of byCollection.values()) {
    group.sort(compareCandidatesDesc);
    let rank = 0;
    for (const entry of group) entry.rank = entry.candidate ? rank++ : Infinity;
    // waitingTwins compares the newest 200 rows other than the proposal itself.
    const compares = (from, to) => from.shown && from.feat !== null && to.candidate
      && (to.rank < MAX_TWIN_CANDIDATES || (to.rank === MAX_TWIN_CANDIDATES && from.rank < MAX_TWIN_CANDIDATES));
    const lists = Array.from({ length: group.length }, () => []);
    for (let i = 0; i < group.length; i++) {
      const a = group[i];
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j];
        const forA = compares(a, b), forB = compares(b, a);
        if (!forA && !forB) continue;
        const relation = twinRelation(a.fact_id, a.feat, b.fact_id, b.feat);
        if (!relation) continue;
        if (forA) lists[i].push({ proposal_id: b.id, fact_id: b.fact_id, relation });
        if (forB) lists[j].push({ proposal_id: a.id, fact_id: a.fact_id, relation });
      }
    }
    for (let i = 0; i < group.length; i++) {
      if (!group[i].shown || group[i].feat === null) continue;
      result.set(group[i].id, rankTwins(lists[i], max));
    }
  }
  return result;
}

export async function purgeOutcomesForFact(db, args) {
  if (!isObject(args)) throw new MemoryError('INVALID_ARGUMENTS');
  const owner = identifier(args.owner_id);
  const collection = identifier(args.collection_id);
  const factId = identifier(args.fact_id);
  try {
    const result = await db.prepare('DELETE FROM memory_local_proposal_outcomes WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(owner, collection, factId).run();
    return { fact_id: factId, deleted: (result?.meta?.changes ?? 0) > 0 };
  } catch (error) {
    if (/no such table/i.test(String(error?.message ?? error))) return { fact_id: factId, deleted: false };
    throw error;
  }
}

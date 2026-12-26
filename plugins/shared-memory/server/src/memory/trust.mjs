/**
 * Deterministic trust projection (evidence bundle) and explicit conflict detection.
 *
 * Pure, Worker-safe module (no Node built-ins, no filesystem, no model calls). It only reads
 * approved ledger rows and existing attestation tables in fixed batches; it never writes.
 *
 * The projection is deliberately conservative:
 *  - `signature.status` is `verified` only when a caller actually verified the receipt signature;
 *    otherwise a signed receipt is `not_checked` and an unsigned fact is `unsigned`;
 *  - `evidence.status` is `checked` only when every declared link/witness could be evaluated
 *    deterministically against facts visible in this collection; workspace witnesses and hidden
 *    targets stay `not_checked` without exposing the hidden fact's id or metadata;
 *  - explicit conflicts come only from approved `contradicts`/`supersedes` links between eligible
 *    (current, non-deleted, valid) facts of the same collection, bidirectionally. Pending proposals
 *    never change a fact's status.
 */
import { currentRows, isCurrent } from './ledger.mjs';
import { publicKeyFingerprint } from './attestation.mjs';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function payloadOf(row) {
 if (!isPlainObject(row)) return {};
 if (isPlainObject(row.payload)) return row.payload;
 if (typeof row.payload_json === 'string') {
  try {
   const parsed = JSON.parse(row.payload_json);
   if (isPlainObject(parsed)) return parsed;
  } catch { /* fall through */ }
 }
 if (isPlainObject(row.payload_json)) return row.payload_json;
 return row;
}
const rowIdOf = row => row?.id ?? row?.fact_id;
const isDeleted = row => !!row && (row.deleted === true || row.deleted === 1 || row.deleted === '1');

export function validityState(payload, at = Date.now()) {
 const from = payload?.valid_from === undefined || payload?.valid_from === null ? null : Date.parse(payload.valid_from);
 if (from !== null && Number.isFinite(from) && from > at) return 'not_yet_valid';
 const expires = payload?.expires_at === undefined || payload?.expires_at === null ? null : Date.parse(payload.expires_at);
 if (expires !== null && Number.isFinite(expires) && expires <= at) return 'expired';
 return 'valid';
}

export function isEligibleRow(row, now = Date.now()) {
 if (!isPlainObject(row) || isDeleted(row)) return false;
 const id = rowIdOf(row);
 if (typeof id !== 'string') return false;
 return validityState(payloadOf(row), now) === 'valid';
}

function eligibleMapOf(rows, now) {
 const map = new Map();
 if (!Array.isArray(rows)) return map;
 for (const row of rows) {
  if (!isEligibleRow(row, now)) continue;
  map.set(rowIdOf(row), row);
 }
 return map;
}

function linksOf(payload) {
 return Array.isArray(payload?.links) ? payload.links : [];
}
function witnessesOf(payload) {
 return Array.isArray(payload?.witnesses) ? payload.witnesses : [];
}
const CONFLICT_TYPES = new Set(['contradicts', 'supersedes']);

function sortRelations(list) {
 const seen = new Set(), out = [];
 for (const item of list) {
  const key = `${item.type}\0${item.direction}\0${item.other_id}\0${item.other_version}`;
  if (seen.has(key)) continue;
  seen.add(key);
  out.push(item);
 }
 return out.sort((a, b) => cmp(a.type, b.type) || cmp(a.direction, b.direction) || cmp(a.other_id, b.other_id) || (a.other_version ?? 0) - (b.other_version ?? 0));
}

/**
 * Explicit bidirectional conflicts among eligible rows of one collection.
 * Only links whose target is also eligible and visible in the supplied rows are reported, so a
 * deleted, purged, expired, future, missing or foreign-collection fact never leaks through here.
 * Returns { by_id: Map<id, relations[]>, contested_ids }.
 */
export function detectExplicitConflicts(rows, { now = Date.now() } = {}) {
 const eligible = eligibleMapOf(rows, now);
 const byId = new Map();
 const add = (id, relation) => {
  const list = byId.get(id);
  if (list) list.push(relation); else byId.set(id, [relation]);
 };
 const ordered = [...eligible.entries()].sort(([a], [b]) => cmp(a, b));
 for (const [sourceId, row] of ordered) {
  const sourceVersion = row.version ?? null;
  for (const link of linksOf(payloadOf(row))) {
   if (!isPlainObject(link) || !CONFLICT_TYPES.has(link.type) || typeof link.target_id !== 'string') continue;
   const targetId = link.target_id;
   if (targetId === sourceId) continue;
   const target = eligible.get(targetId);
   if (!target) continue;
   const targetVersion = target.version ?? null;
   add(sourceId, { type: link.type, direction: 'outgoing', other_id: targetId, other_version: targetVersion });
   add(targetId, { type: link.type, direction: 'incoming', other_id: sourceId, other_version: sourceVersion });
  }
 }
 for (const [id, list] of byId) byId.set(id, sortRelations(list));
 const contested_ids = [...byId.keys()].sort(cmp);
 return { by_id: byId, contested_ids };
}

/** Conflicts of one returned fact (possibly a historical version) against the eligible rows of its collection. */
function conflictsForFact(id, version, payload, eligibleRows, eligible, now) {
 const relations = [];
 const sourceVersion = version ?? null;
 for (const link of linksOf(payload)) {
  if (!isPlainObject(link) || !CONFLICT_TYPES.has(link.type) || typeof link.target_id !== 'string') continue;
  const targetId = link.target_id;
  if (targetId === id) continue;
  const target = eligible.get(targetId);
  if (!target) continue;
  relations.push({ type: link.type, direction: 'outgoing', other_id: targetId, other_version: target.version ?? null });
 }
 for (const row of Array.isArray(eligibleRows) ? eligibleRows : []) {
  if (!isEligibleRow(row, now)) continue;
  const sourceId = rowIdOf(row);
  if (sourceId === id) continue;
  for (const link of linksOf(payloadOf(row))) {
   if (!isPlainObject(link) || !CONFLICT_TYPES.has(link.type) || link.target_id !== id) continue;
   relations.push({ type: link.type, direction: 'incoming', other_id: sourceId, other_version: row.version ?? null });
  }
 }
 return sortRelations(relations.map(r => ({ ...r, other_version: r.other_version ?? null })));
}

/**
 * Explicit conflicts a pending proposal would create/detect against eligible current facts.
 * Bidirectional: declared `contradicts`/`supersedes` links to an eligible target, and eligible
 * current facts linking to the proposal's fact_id. Hidden/ineligible targets are omitted.
 * This is advisory for review; it never changes any fact's state.
 */
export function findProposalConflicts(command, rows, { now = Date.now() } = {}) {
 if (!command || typeof command !== 'object' || command.operation !== 'put') return [];
 const id = command.fact_id;
 if (typeof id !== 'string') return [];
 const eligible = eligibleMapOf(rows, now);
 const relations = [];
 for (const link of linksOf(command)) {
  if (!isPlainObject(link) || !CONFLICT_TYPES.has(link.type) || typeof link.target_id !== 'string') continue;
  const targetId = link.target_id;
  if (targetId === id) continue;
  const target = eligible.get(targetId);
  if (!target) continue;
  relations.push({ type: link.type, direction: 'outgoing', target_id: targetId, target_version: target.version ?? null });
 }
 const ordered = [...eligible.entries()].sort(([a], [b]) => cmp(a, b));
 for (const [sourceId, row] of ordered) {
  if (sourceId === id) continue;
  for (const link of linksOf(payloadOf(row))) {
   if (!isPlainObject(link) || !CONFLICT_TYPES.has(link.type) || link.target_id !== id) continue;
   relations.push({ type: link.type, direction: 'incoming', target_id: sourceId, target_version: row.version ?? null });
  }
 }
 const seen = new Set(), out = [];
 for (const item of relations) {
  const key = `${item.type}\0${item.direction}\0${item.target_id}\0${item.target_version}`;
  if (seen.has(key)) continue;
  seen.add(key);
  out.push(item);
 }
 return out.sort((a, b) => cmp(a.type, b.type) || cmp(a.direction, b.direction) || cmp(a.target_id, b.target_id) || (a.target_version ?? 0) - (b.target_version ?? 0));
}

/** Deterministic structural evidence assessment for one fact against eligible visible rows. */
function evidenceForPayload(id, collection, payload, eligible, now) {
 const links = linksOf(payload);
 const witnesses = witnessesOf(payload);
 const declaredLinks = links.length, declaredWitnesses = witnesses.length;
 if (!declaredLinks && !declaredWitnesses) {
  return { status: 'not_checked', reason: 'NO_EVIDENCE', declared_links: 0, declared_witnesses: 0, checked_links: 0, checked_witnesses: 0, unchecked: 0, drifted: false };
 }
 const reasons = new Set(), driftKinds = new Set();
 let checkedLinks = 0, checkedWitnesses = 0, unchecked = 0, drifted = false;
 for (const link of links) {
  if (!isPlainObject(link) || typeof link.target_id !== 'string') { unchecked++; reasons.add('INVALID_LINK'); continue; }
  if (!eligible.has(link.target_id)) { unchecked++; reasons.add('TARGET_NOT_ELIGIBLE'); continue; }
  checkedLinks++;
 }
 for (const witness of witnesses) {
  if (!isPlainObject(witness)) { unchecked++; reasons.add('INVALID_WITNESS'); continue; }
  if (witness.kind === 'fact_version') {
   const targetCollection = typeof witness.collection === 'string' ? witness.collection : collection;
   if (targetCollection !== collection) { unchecked++; reasons.add('CROSS_COLLECTION_NOT_CHECKED'); continue; }
   const target = eligible.get(witness.fact_id);
   if (!target) { unchecked++; reasons.add('TARGET_NOT_ELIGIBLE'); continue; }
   checkedWitnesses++;
   if (target.version !== witness.version) { drifted = true; driftKinds.add('fact_version'); }
  } else {
   unchecked++;
   reasons.add('WORKSPACE_UNAVAILABLE');
  }
 }
 const status = unchecked === 0 ? 'checked' : 'not_checked';
 return {
  status, ...(reasons.size ? { reasons: [...reasons].sort(cmp) } : {}),
  declared_links: declaredLinks, declared_witnesses: declaredWitnesses,
  checked_links: checkedLinks, checked_witnesses: checkedWitnesses,
  unchecked, drifted, ...(driftKinds.size ? { drift_kinds: [...driftKinds].sort(cmp) } : {})
 };
}

/** Batch-load signature state metadata for facts without verifying signatures here. */
export async function loadSignatureMap(db, owner, collection, facts) {
 const out = new Map();
 const list = Array.isArray(facts) ? facts : [];
 const ids = [...new Set(list.map(f => f?.id).filter(id => typeof id === 'string'))];
 if (!ids.length) return out;
 const marks = ids.map(() => '?').join(',');
 const localPage = typeof db.currentTrustRows === 'function' && list.length <= 50;
 const scoped = localPage || ids.length <= 40;
 let rows;
 try {
  // Small reads (the common case) use one bounded IN query; large collection reads use one
  // collection query instead of a query per fact (no N+1).
  const sql = localPage
   ? `WITH wanted AS (SELECT DISTINCT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS version FROM json_each(?3))
      SELECT r.fact_id,r.version,r.request_id,a.seq,a.key_id,a.chain_hash,k.public_key_jwk
      FROM wanted w CROSS JOIN memory_receipts r ON r.owner_id=?1 AND r.collection_id=?2 AND r.fact_id=w.id AND r.version=w.version
      LEFT JOIN memory_receipt_attestations a
       ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
      LEFT JOIN memory_attestation_keys k ON k.owner_id=r.owner_id AND k.key_id=a.key_id`
   : scoped
   ? `SELECT r.fact_id,r.version,r.request_id,a.seq,a.key_id,a.chain_hash,k.public_key_jwk
      FROM memory_receipts r LEFT JOIN memory_receipt_attestations a
       ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
      LEFT JOIN memory_attestation_keys k ON k.owner_id=r.owner_id AND k.key_id=a.key_id
      WHERE r.owner_id=? AND r.collection_id=? AND r.fact_id IN (${marks})`
   : `SELECT r.fact_id,r.version,r.request_id,a.seq,a.key_id,a.chain_hash,k.public_key_jwk
      FROM memory_receipts r LEFT JOIN memory_receipt_attestations a
       ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
      LEFT JOIN memory_attestation_keys k ON k.owner_id=r.owner_id AND k.key_id=a.key_id
      WHERE r.owner_id=? AND r.collection_id=?`;
  const args = localPage ? [owner, collection, JSON.stringify(list.map(f => [f?.id, f?.version]))]
   : scoped ? [owner, collection, ...ids] : [owner, collection];
  rows = (await db.prepare(sql).bind(...args).all()).results ?? [];
 } catch (error) {
  if (!/no such table/i.test(String(error?.message ?? error))) {
   // A failed metadata lookup is never reported as verified or unsigned: keep the bundle honest.
   for (const fact of list) out.set(`${fact?.id}\0${fact?.version}`, { status: 'not_checked', reason: 'VERIFICATION_UNAVAILABLE' });
   return out;
  }
  // Older databases without attestation tables can still distinguish a missing receipt; no signed row exists.
  try {
   const sql = scoped
    ? `SELECT fact_id,version,request_id,NULL AS seq,NULL AS key_id,NULL AS chain_hash FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id IN (${marks})`
    : `SELECT fact_id,version,request_id,NULL AS seq,NULL AS key_id,NULL AS chain_hash FROM memory_receipts WHERE owner_id=? AND collection_id=?`;
   const args = scoped ? [owner, collection, ...ids] : [owner, collection];
   rows = (await db.prepare(sql).bind(...args).all()).results ?? [];
  } catch {
   for (const fact of list) out.set(`${fact?.id}\0${fact?.version}`, { status: 'not_checked', reason: 'VERIFICATION_UNAVAILABLE' });
   return out;
  }
 }
 const receipts = new Map();
 const fingerprintCache = new Map();
 for (const row of rows) {
  receipts.set(`${row.fact_id}\0${row.version}`, row);
  if (row.key_id && row.public_key_jwk && !fingerprintCache.has(row.key_id)) {
   let fingerprint = null;
   try { fingerprint = await publicKeyFingerprint(JSON.parse(row.public_key_jwk)); } catch { fingerprint = null; }
   fingerprintCache.set(row.key_id, fingerprint);
  }
 }
 for (const fact of list) {
  const key = `${fact?.id}\0${fact?.version}`;
  const row = receipts.get(key);
  if (!row) { out.set(key, { status: 'unsigned', reason: 'NO_RECEIPT' }); continue; }
  if (row.seq === null || row.seq === undefined) { out.set(key, { status: 'unsigned', reason: 'UNSIGNED_RECEIPT' }); continue; }
  const keyFingerprint = fingerprintCache.get(row.key_id);
  out.set(key, { status: 'not_checked', key_id: row.key_id, ...(keyFingerprint ? { key_fingerprint: keyFingerprint } : {}), seq: row.seq, chain_hash: row.chain_hash });
 }
 return out;
}

/** Signature projection from an actually completed local verification result. */
export function signatureFromAttestation(a) {
 if (!a || typeof a !== 'object') return { status: 'not_checked', anchored: false };
 if (a.purged_tombstone) return {
  status: 'purged', anchored: false,
  ...(a.key_id ? { key_id: a.key_id } : {}), ...(a.key_fingerprint ? { key_fingerprint: a.key_fingerprint } : {}),
  ...(a.reason ? { reason: a.reason } : {})
 };
 const status = a.status === 'verified' ? 'verified' : a.status === 'unsigned' ? 'unsigned' : a.status === 'tampered' ? 'tampered' : 'not_checked';
  return {
   status, anchored: false,
   ...(a.current_key_trusted === false ? { current_key_trusted: false, key_trust_reason: a.key_trust_reason ?? 'KEY_REVOKED' } : {}),
   ...(a.key_id ? { key_id: a.key_id } : {}), ...(a.key_fingerprint ? { key_fingerprint: a.key_fingerprint } : {}),
  ...(Number.isSafeInteger(a.seq) ? { seq: a.seq } : {}),
  ...(a.chain_hash ? { chain_hash: a.chain_hash } : {}),
  ...(status === 'verified' && typeof a.late_attestation === 'boolean' ? { late_attestation: a.late_attestation } : {}),
  ...(a.reason ? { reason: a.reason } : {})
 };
}

function trustIsTrusted(signature, conflictExplicit, evidence) {
 return signature?.status === 'verified' && signature?.current_key_trusted !== false &&
  conflictExplicit !== true && evidence?.status === 'checked' && evidence?.drifted !== true;
}

/** Update an existing trust bundle after a real signature verification without inventing verification. */
export function applySignatureToTrust(trust, attestation) {
 if (!trust || typeof trust !== 'object') return trust;
 const signature = signatureFromAttestation(attestation);
 const conflictExplicit = trust.conflict?.explicit === true;
 const next = { ...trust, anchored: false, signature, trusted: trustIsTrusted(signature, conflictExplicit, trust.evidence) };
 if (signature.status === 'tampered' || signature.status === 'purged') next.trusted = false;
 return next;
}

export function buildTrustBundle(fact, { conflicts = [], signature, evidence, now = Date.now(), collection = null } = {}) {
 // D4b(c): no external anchor proof is configured in this batch; anchored is explicit and always false.
 // `trusted` describes signature/evidence conditions only and is not an identity claim.
 const anchored = false;
 const sig = { ...(signature && typeof signature === 'object' ? signature : { status: 'unsigned', reason: 'NO_RECEIPT' }), anchored };
 const ev = evidence && typeof evidence === 'object' ? evidence : { status: 'not_checked', reason: 'NO_EVIDENCE', drifted: false };
 const relations = Array.isArray(conflicts) ? conflicts.map(r => {
  const other_id = r.other_id ?? r.target_id;
  const other_version = r.other_version ?? r.target_version ?? null;
  return { type: r.type, direction: r.direction, other_id, other_version, target_id: other_id, target_version: other_version };
 }) : [];
 const explicit = relations.length > 0;
 const hasCurrentVersion = Number.isSafeInteger(fact.current_version);
 const historical = fact.historical === true || fact.as_of !== undefined || (hasCurrentVersion && fact.current_version !== fact.version);
 const status = explicit ? 'contested' : historical ? 'historical' : 'current';
 const state = validityState({ valid_from: fact.valid_from, expires_at: fact.expires_at ?? null }, now);
 const trust = {
  status,
  version: fact.version,
  provenance: {
   collection: fact.collection ?? collection,
   fact_id: fact.id,
   version: fact.version,
   source: fact.source,
   actor: fact.actor,
   recorded_at_utc: fact.recorded_at_utc
  },
  validity: {
   valid_from: fact.valid_from ?? null,
   expires_at: fact.expires_at ?? null,
   state,
   ...(fact.as_of ? { as_of: fact.as_of } : {})
  },
  signature: sig,
  anchored,
  evidence: ev,
  conflict: { explicit, contested: explicit, relations },
  trusted: trustIsTrusted(sig, explicit, ev)
 };
 return trust;
}

async function loadAsOfRows(db, owner, collection, validAtIso, recordedAtMs) {
 const select = withPurges => `SELECT v.fact_id AS id,v.fact_id,v.collection_id,v.version,v.payload_json,v.actor,v.recorded_at_ms
  FROM memory_versions v
  WHERE v.owner_id=? AND v.collection_id=? AND v.recorded_at_ms<=?
   AND v.operation!='delete'
   AND v.version=(SELECT MAX(v2.version) FROM memory_versions v2
    WHERE v2.owner_id=v.owner_id AND v2.collection_id=v.collection_id AND v2.fact_id=v.fact_id AND v2.recorded_at_ms<=?)
   ${withPurges ? "AND NOT EXISTS(SELECT 1 FROM memory_purges p WHERE p.owner_id=v.owner_id AND p.collection_id=v.collection_id AND p.fact_id=v.fact_id)" : ''}
   AND json_extract(v.payload_json,'$.valid_from')<=?
   AND (json_extract(v.payload_json,'$.expires_at') IS NULL OR json_extract(v.payload_json,'$.expires_at')>?)
   AND NOT EXISTS(SELECT 1 FROM memory_facts h WHERE h.owner_id=v.owner_id AND h.collection_id=v.collection_id AND h.id=v.fact_id AND h.deleted=1)
  ORDER BY v.fact_id ASC`;
 const run = sql => db.prepare(sql).bind(owner, collection, recordedAtMs, recordedAtMs, validAtIso, validAtIso).all();
 try { return (await run(select(true))).results ?? []; }
 catch (error) {
  if (!/no such table/i.test(String(error?.message ?? error))) throw error;
  return (await run(select(false))).results ?? [];
 }
}

function payloadForFact(fact, row) {
 if (row && row.version === fact.version) {
  const parsed = payloadOf(row);
  if (isPlainObject(parsed)) return parsed;
 }
 return {
  content: fact.content, source: fact.source, observed_at: fact.observed_at,
  valid_from: fact.valid_from, expires_at: fact.expires_at ?? null,
  ...(fact.links !== undefined && { links: fact.links }),
  ...(fact.witnesses !== undefined && { witnesses: fact.witnesses })
 };
}

/**
 * Add deterministic `status` and `trust` (evidence bundle) to already-read fact views.
 * All reads happen in a fixed number of batched queries, independent of the number of facts.
 * `rows` can be supplied by the caller when it already loaded the canonical eligible snapshot.
 */
export async function projectReadFacts(db, owner, collection, facts, options = {}) {
 const list = Array.isArray(facts) ? facts : [];
 if (!list.length) return [];
 const { now = Date.now(), rows: providedRows, asOf = null, signatureResults = null, includeOtherRows = true, boundedCurrent = false } = options;
 const referenceNow = asOf ? Date.parse(asOf.valid_at) : now;
 if (Number.isNaN(referenceNow)) return list;
 let rows;
 if (!includeOtherRows) rows = [];
 else if (providedRows) rows = providedRows;
 else if (asOf) rows = await loadAsOfRows(db, owner, collection, asOf.valid_at, asOf.recorded_at_ms);
 else if (boundedCurrent && list.length <= 50 && typeof db.currentTrustRows === 'function') {
  const ids = [...new Set(list.map(f => f.id))];
  // The canonical head can have changed since retrieval. Include targets from
  // the served view as well, so version-mismatch evidence stays conservative.
  const targets = new Set();
  for (const f of list) {
   for (const l of linksOf(f)) if (typeof l?.target_id === 'string') targets.add(l.target_id);
   for (const w of witnessesOf(f)) if (w?.kind === 'fact_version' && typeof w.fact_id === 'string' &&
      (typeof w.collection !== 'string' || w.collection === collection)) targets.add(w.fact_id);
  }
  rows = await db.currentTrustRows(owner, collection, ids, [...targets], now);
 }
 else rows = (await currentRows(db, owner, collection)).filter(row => isCurrent(row, now));
 const eligible = eligibleMapOf(rows, referenceNow);
 const conflictIndex = detectExplicitConflicts(rows, { now: referenceNow }).by_id;
 const signatures = signatureResults ?? await loadSignatureMap(db, owner, collection, list);
 return list.map(fact => {
  const id = fact.id, version = fact.version;
  const row = eligible.get(id);
  const payload = payloadForFact(fact, row);
  const matchesHead = !!row && row.version === version;
  const explicitHistoricalRead = asOf !== null || fact.historical === true || fact.as_of !== undefined || Number.isSafeInteger(fact.current_version);
  const canonicalMismatch = !matchesHead && !explicitHistoricalRead;
  const relations = matchesHead
   ? (conflictIndex.get(id) ?? [])
   : conflictsForFact(id, version, payload, rows, eligible, referenceNow);
  let evidence = evidenceForPayload(id, matchesHead && includeOtherRows ? row.collection_id ?? null : collection, payload, eligible, referenceNow);
  if (canonicalMismatch) {
   // The served fact no longer matches the fresh canonical snapshot (concurrent change/delete):
   // never claim checked evidence or trust from a stale snapshot.
   evidence = { ...evidence, status: 'not_checked', reason: 'CANONICAL_VERSION_MISMATCH', unchecked: (evidence.unchecked ?? 0) + 1, drifted: false };
  }
  const signature = signatures.get(`${id}\0${version}`) ?? { status: 'unsigned', reason: 'NO_RECEIPT' };
  const trust = buildTrustBundle(fact, { conflicts: relations, signature, evidence, now: referenceNow, collection });
  return { ...fact, status: trust.status, trust };
 });
}

/** Eligible current rows for several collections in one query (review/proposal helpers). */
export async function loadCurrentRowsForCollections(db, owner, collections, { now = Date.now() } = {}) {
 const cols = Array.isArray(collections) ? collections.filter(c => typeof c === 'string') : [];
 const out = new Map(cols.map(c => [c, []]));
 if (!cols.length) return out;
 const marks = cols.map(() => '?').join(',');
 const rows = (await db.prepare(`SELECT f.*,v.payload_json,v.actor,v.recorded_at_ms FROM memory_facts f
  JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
  WHERE f.owner_id=? AND f.collection_id IN (${marks}) AND f.deleted=0 ORDER BY f.collection_id,f.id`)
  .bind(owner, ...cols).all()).results ?? [];
 for (const row of rows) {
  if (!isCurrent(row, now)) continue;
  const list = out.get(row.collection_id);
  if (list) list.push(row);
 }
 return out;
}

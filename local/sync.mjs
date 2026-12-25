/**
 * Local sync client for the Worker's /memory/sync endpoint. Zero dependencies, uses fetch only.
 * Pull never writes before the cryptographic checks in applySignedDelta pass; push sends only attested receipts.
 * The bearer token is sent as a header and is never logged or placed in an error message.
 */
import { MemoryError, identifier } from '../src/memory/ledger.mjs';
import { exportSignedDelta, applySignedDelta } from '../src/memory/sync.mjs';
import { GENESIS_HASH, verifyCollectionChain } from '../src/memory/attestation.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { purgeUsageForFact } from './usage.mjs';
import { purgeOutcomesForFact } from './proposal-outcomes.mjs';

export const SYNC_PATH = '/memory/sync';
export const SYNC_CHECKPOINT_FORMAT = 'shared-memory-sync-checkpoint-v1';
export const MAX_SYNC_BODY_BYTES = 512 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const fail = code => { throw new MemoryError(code); };
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonNegativeInt = (value, min = 0) => Number.isSafeInteger(value) && value >= min && value <= 1e9;

/** https:// anywhere, plain http:// only for loopback (local tests). No credentials, query or fragment. */
export function validateRemoteUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { return fail('INVALID_REMOTE_URL'); }
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!ok || url.username || url.password || url.search || url.hash) fail('INVALID_REMOTE_URL');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function checked({ remoteUrl, token, collection, sinceSeq, limit, ownerId }) {
  if (ownerId !== undefined) identifier(ownerId);
  const base = validateRemoteUrl(remoteUrl);
  if (typeof token !== 'string' || !token || /[\r\n\0]/.test(token)) fail('INVALID_ARGUMENTS');
  identifier(collection);
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID_ARGUMENTS');
  return base;
}

/** Read at most MAX_RESPONSE_BYTES real bytes (not UTF-16 units), stopping the download as soon as the limit is crossed. */
async function readLimited(response) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) fail('SYNC_REMOTE_ERROR');
  let bytes;
  try {
    if (response.body?.getReader) {
      const reader = response.body.getReader(), chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) { try { await reader.cancel(); } catch { /* already closed */ } fail('SYNC_REMOTE_ERROR'); }
        chunks.push(value);
      }
      bytes = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    } else bytes = new TextEncoder().encode(await response.text());
  } catch (error) { if (error instanceof MemoryError) throw error; return fail('SYNC_REMOTE_UNAVAILABLE'); }
  if (bytes.byteLength > MAX_RESPONSE_BYTES) fail('SYNC_REMOTE_ERROR');
  return new TextDecoder().decode(bytes);
}

async function call(fetchImpl, url, token, init = {}) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...init,
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...init.headers } });
  } catch { return fail('SYNC_REMOTE_UNAVAILABLE'); }
  const text = await readLimited(response);
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
  if (!response.ok) {
    const code = typeof body?.error === 'string' && /^[A-Z_]{3,40}$/.test(body.error) ? body.error : 'SYNC_REMOTE_ERROR';
    throw new MemoryError(response.status === 401 ? 'SYNC_REMOTE_UNAUTHORIZED' : code);
  }
  if (body === null || typeof body !== 'object') fail('SYNC_REMOTE_ERROR');
  return body;
}

/** M03: whitelist and validate the remote apply result, even on HTTP 200, before anything is printed or reused. */
function checkedApplyResult(value) {
  if (!isPlainObject(value) || value.ok !== true) fail('SYNC_REMOTE_ERROR');
  if (![value.applied, value.skipped, value.conflicts, value.last_seq].every(v => nonNegativeInt(v))) fail('SYNC_REMOTE_ERROR');
  let proposals = [];
  if (value.conflict_proposals !== undefined) {
    if (!Array.isArray(value.conflict_proposals) || value.conflict_proposals.length > 1000) fail('SYNC_REMOTE_ERROR');
    proposals = value.conflict_proposals.map(item => {
      if (!isPlainObject(item)) fail('SYNC_REMOTE_ERROR');
      for (const key of ['proposal_id', 'request_id', 'fact_id', 'operation', 'source_request_id']) {
        if (typeof item[key] !== 'string' || !item[key] || item[key].length > 256) fail('SYNC_REMOTE_ERROR');
      }
      if (!nonNegativeInt(item.expected_version)) fail('SYNC_REMOTE_ERROR');
      return { proposal_id: item.proposal_id, request_id: item.request_id, fact_id: item.fact_id, operation: item.operation,
        expected_version: item.expected_version, source_request_id: item.source_request_id };
    });
  }
  const out = { ok: true, applied: value.applied, skipped: value.skipped, conflicts: value.conflicts, conflict_proposals: proposals, last_seq: value.last_seq };
  if (value.halted_at_seq !== undefined) {
    if (!nonNegativeInt(value.halted_at_seq, 1)) fail('SYNC_REMOTE_ERROR');
    out.halted_at_seq = value.halted_at_seq;
  }
  return out;
}

/** M04: trusted independent checkpoint bound to owner/collection. It is never taken from the peer response. */
export function normalizeAnchor(anchor, { owner, collection } = {}) {
  if (!isPlainObject(anchor)) fail('INVALID_ANCHOR');
  if (typeof anchor.owner_id !== 'string' || !anchor.owner_id || typeof anchor.collection !== 'string' || !anchor.collection) fail('INVALID_ANCHOR');
  if (owner !== undefined && anchor.owner_id !== owner) fail('INVALID_ANCHOR');
  if (collection !== undefined && anchor.collection !== collection) fail('INVALID_ANCHOR');
  if (!nonNegativeInt(anchor.seq)) fail('INVALID_ANCHOR');
  if (typeof anchor.chain_hash !== 'string' || !/^[0-9a-f]{64}$/.test(anchor.chain_hash)) fail('INVALID_ANCHOR');
  if (anchor.seq === 0 && anchor.chain_hash !== GENESIS_HASH) fail('INVALID_ANCHOR');
  return { owner_id: anchor.owner_id, collection: anchor.collection, seq: anchor.seq, chain_hash: anchor.chain_hash };
}

/** Local chain hash at a unified sequence position (0 is the synthetic genesis). */
export async function localChainHashAt(db, owner, collection, seq) {
  if (seq === 0) return GENESIS_HASH;
  for (const table of ['memory_receipt_attestations', 'memory_purge_attestations']) {
    try {
      const row = await db.prepare(`SELECT chain_hash FROM ${table} WHERE owner_id=? AND collection_id=? AND seq=?`).bind(owner, collection, seq).first();
      if (row?.chain_hash) return row.chain_hash;
    } catch (error) {
      if (!String(error?.message ?? error).includes('no such table')) throw error;
    }
  }
  return null;
}

function notVerifiedCompleteness(reason, anchor = null) {
  return { status: 'unverified', reason, ...(anchor && { anchor }), absence_of_unknown_events: 'unprovable',
    note: 'Trusted anchor not verified; absence of unknown events can never be proven from peer flags alone.' };
}
function noAnchorCompleteness() {
  return { status: 'not_verified', reason: 'NO_TRUSTED_ANCHOR', absence_of_unknown_events: 'unprovable',
    note: 'No independent checkpoint was supplied; has_more/tip_hash from the peer are not a completeness proof.' };
}

/** M03: keep the POST body under the Worker's 512 KiB limit by trimming the page prefix and marking has_more. */
function pageWith(bundle, entries, trimmed) {
  const last = entries[entries.length - 1];
  const lastSeq = last ? (Number.isSafeInteger(last.seq) ? last.seq : last.attestation?.seq) : bundle.since_seq;
  const tip = last ? (typeof last.chain_hash === 'string' ? last.chain_hash : last.attestation?.chain_hash) : bundle.tip_hash;
  return { ...bundle, entries, last_seq: Number.isSafeInteger(lastSeq) ? lastSeq : bundle.since_seq, tip_hash: tip ?? bundle.tip_hash,
    has_more: trimmed ? true : bundle.has_more };
}
export function fitSyncBundleToBodyLimit(bundle, maxBytes = MAX_SYNC_BODY_BYTES) {
  if (!isPlainObject(bundle) || !Array.isArray(bundle.entries)) fail('INVALID_ARGUMENTS');
  const sizeOf = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (sizeOf(bundle) <= maxBytes) return bundle;
  const entries = bundle.entries;
  let low = 0, high = entries.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (sizeOf(pageWith(bundle, entries.slice(0, mid), true)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low < 1) fail('SYNC_REMOTE_ERROR'); // even the first entry cannot fit the remote body limit
  return pageWith(bundle, entries.slice(0, low), true);
}

/** The local owner by default; `ownerId` lets a database that holds the cloud owner's ledger sync under that same signed identity. */
function syncIdentity(principal, collection, ownerId) {
  const who = principal ?? ownerPrincipal({ collections: [collection] });
  return ownerId === undefined ? who : { ...who, owner_id: ownerId };
}

/** Download a signed delta and apply it locally. Nothing is written unless every signature and chain link verifies. */
export async function pullSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, ownerId, maxSeq, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit, ownerId });
  if (maxSeq !== undefined && (!nonNegativeInt(maxSeq) || maxSeq < sinceSeq)) fail('INVALID_ARGUMENTS');
  const who = syncIdentity(principal, collection, ownerId);
  const query = new URLSearchParams({ collection, since_seq: String(sinceSeq), limit: String(limit) });
  let bundle = await call(fetchImpl, `${base}${SYNC_PATH}?${query}`, token);
  if (bundle.collection !== collection) fail('SYNC_TAMPERED');
  // M04: the page must answer the cursor we asked for, and an empty page must confirm that same cursor
  // instead of carrying an ignored bogus last_seq or claiming more pages.
  if (bundle.since_seq !== sinceSeq || !Array.isArray(bundle.entries)) fail('SYNC_TAMPERED');
  const entrySeq = e => Number.isSafeInteger(e?.seq) ? e.seq : e?.attestation?.seq;
  if (bundle.entries.length === 0) {
    if (bundle.last_seq !== sinceSeq || bundle.has_more === true) fail('SYNC_TAMPERED');
  } else {
    const last = bundle.entries[bundle.entries.length - 1];
    if (bundle.last_seq !== entrySeq(last)) fail('SYNC_TAMPERED');
  }
  // M04: never apply entries beyond the requested bounded prefix even if the peer sends too much.
  if (maxSeq !== undefined && bundle.entries.length) {
    const kept = bundle.entries.filter(entry => { const seq = entrySeq(entry); return Number.isSafeInteger(seq) && seq <= maxSeq; });
    if (kept.length !== bundle.entries.length) {
      const last = kept[kept.length - 1];
      bundle = { ...bundle, entries: kept,
        last_seq: kept.length ? entrySeq(last) : sinceSeq,
        tip_hash: kept.length ? (last?.chain_hash ?? last?.attestation?.chain_hash ?? bundle.tip_hash) : bundle.tip_hash,
        has_more: true };
      if (!kept.length) fail('SYNC_TAMPERED');
      if (bundle.since_seq !== sinceSeq) fail('SYNC_TAMPERED');
    }
  }
  const applied = await applySignedDelta(db, who, bundle);
  if (!Number.isSafeInteger(applied.last_seq) || applied.last_seq < sinceSeq || applied.last_seq > bundle.last_seq) fail('SYNC_TAMPERED');
  // L4: a purge must also clear derived local state (vectors, usage counters), best effort.
  // Only purges actually applied or confirmed locally count: entries past last_seq (e.g. after a conflict halt) stay untouched.
  const owner = who.owner_id;
  const appliedSeq = Number.isSafeInteger(applied.last_seq) ? applied.last_seq : sinceSeq;
  const purgedIds = new Set();
  for (const e of bundle.entries) {
    if (e?.kind !== 'purge' && e?.purged !== true) continue;
    const seq = e?.attestation?.seq ?? e?.seq;
    const id = e.purge?.fact_id ?? e.receipt?.fact_id;
    if (!Number.isSafeInteger(seq) || seq > appliedSeq || typeof id !== 'string') continue;
    let confirmed = null;
    try { confirmed = await db.prepare('SELECT 1 AS ok FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, id).first(); } catch { /* table absent: nothing confirmed */ }
    if (confirmed) purgedIds.add(id);
  }
  for (const factId of purgedIds) {
    try { await db.prepare('DELETE FROM local_memory_vectors WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId).run(); } catch { /* table absent or locked: best effort */ }
    try { await purgeUsageForFact(db, { owner_id: owner, collection_id: collection, fact_id: factId }); } catch { /* best effort */ }
    try { await purgeOutcomesForFact(db, { owner_id: owner, collection_id: collection, fact_id: factId }); } catch { /* best effort */ }
  }
  return { direction: 'pull', collection, ...applied, has_more: bundle.has_more === true, remote_tip_hash: bundle.tip_hash ?? null,
    completeness: noAnchorCompleteness() };
}

/**
 * M04: pull page by page until the locally verified chain reaches an independently trusted checkpoint.
 * Never trusts peer has_more/tip_hash: continues while a page makes progress even if has_more is false,
 * rejects/suspends on empty or non-progress pages before the anchor, and never claims completeness past it.
 */
export async function pullVerifiedToAnchor(db, options = {}) {
  const { anchor: rawAnchor, collection, sinceSeq = 0, principal, ownerId } = options;
  const who = syncIdentity(principal, collection, ownerId);
  const anchor = normalizeAnchor(rawAnchor, { owner: who.owner_id, collection });
  const owner = who.owner_id;
  let current = sinceSeq, applied = 0, skipped = 0, conflicts = 0, pages = 0, haltedAt = null, last = null, stoppedReason = null;
  const maxPages = 10000;
  const requestedLimit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 100;
  while (current < anchor.seq && pages < maxPages) {
    const remaining = Math.max(1, anchor.seq - current);
    const page = await pullSignedDelta(db, { ...options, sinceSeq: current, limit: Math.min(requestedLimit, remaining), maxSeq: anchor.seq });
    last = page; pages++;
    applied += page.applied; skipped += page.skipped; conflicts += page.conflicts;
    if (page.halted_at_seq !== undefined) haltedAt = page.halted_at_seq;
    if (page.conflicts > 0 || page.halted_at_seq !== undefined) { stoppedReason = 'SYNC_HALTED'; break; }
    if (!Number.isSafeInteger(page.last_seq) || page.last_seq <= current) { stoppedReason = 'ANCHOR_NOT_REACHED'; break; }
    current = Math.min(page.last_seq, anchor.seq);
  }
  if (pages >= maxPages && current < anchor.seq && !stoppedReason) stoppedReason = 'PAGE_LIMIT';
  let status = 'verified_to_anchor', reason = null;
  const localHash = await localChainHashAt(db, owner, collection, anchor.seq);
  if (haltedAt !== null || conflicts > 0 || stoppedReason === 'SYNC_HALTED') { status = 'unverified'; reason = 'SYNC_HALTED'; }
  else if (localHash === null) { status = 'unverified'; reason = stoppedReason ?? 'ANCHOR_NOT_REACHED'; }
  else if (localHash !== anchor.chain_hash) { status = 'unverified'; reason = 'ANCHOR_MISMATCH'; }
  if (status === 'verified_to_anchor') {
    const chain = await verifyCollectionChain(db, owner, collection);
    if (chain.status === 'tampered') { status = 'unverified'; reason = 'LOCAL_CHAIN_TAMPERED'; }
    else if (chain.status !== 'verified') { status = 'unverified'; reason = 'LOCAL_CHAIN_UNVERIFIED'; }
    else if (chain.tip_seq < anchor.seq) { status = 'unverified'; reason = 'LOCAL_CHAIN_INCOMPLETE'; }
  }
  const completeness = status === 'verified_to_anchor'
    ? { status, anchor, trusted_independently: true, beyond_anchor: 'unknown', absence_of_unknown_events: 'unprovable',
        note: 'Verified the signed chain prefix through the independent checkpoint. Events after the anchor and events withheld by the peer remain unknown and cannot be proven absent.' }
    : notVerifiedCompleteness(reason ?? 'ANCHOR_NOT_REACHED', anchor);
  return { direction: 'pull', collection, applied, skipped, conflicts, pages,
    last_seq: last?.last_seq ?? sinceSeq, ...(haltedAt !== null && { halted_at_seq: haltedAt }),
    has_more: last?.has_more === true, anchor, completeness };
}

/** Export attested receipts after `sinceSeq` and send them to the remote. The remote verifies them again. */
export async function pushSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, ownerId, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit, ownerId });
  const who = syncIdentity(principal, collection, ownerId);
  const exported = await exportSignedDelta(db, who, { collection, since_seq: sinceSeq, limit });
  const bundle = fitSyncBundleToBodyLimit(exported);
  const sentLastSeq = bundle.entries.length
    ? (Number.isSafeInteger(bundle.entries[bundle.entries.length - 1]?.seq) ? bundle.entries[bundle.entries.length - 1].seq : bundle.entries[bundle.entries.length - 1]?.attestation?.seq)
    : sinceSeq;
  if (bundle.last_seq !== sentLastSeq) fail('SYNC_TAMPERED');
  const remote = checkedApplyResult(await call(fetchImpl, `${base}${SYNC_PATH}`, token, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bundle) }));
  // M04/cursor guard: the receiver can never confirm past the prefix actually sent.
  if (remote.last_seq < sinceSeq || remote.last_seq > sentLastSeq) fail('SYNC_REMOTE_ERROR');
  if (remote.halted_at_seq !== undefined) {
    if (remote.halted_at_seq <= remote.last_seq || remote.halted_at_seq > sentLastSeq) fail('SYNC_REMOTE_ERROR');
  } else if (remote.last_seq !== sentLastSeq) fail('SYNC_REMOTE_ERROR');
  // M04: expose the receiver's confirmed position, not the end we attempted to send (it may halt earlier).
  return { direction: 'push', collection, sent: bundle.entries.length, last_seq: remote.last_seq,
    sent_last_seq: sentLastSeq, has_more: bundle.has_more === true || bundle !== exported, remote };
}

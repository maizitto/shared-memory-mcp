/**
 * Local sync client for the Worker's /memory/sync endpoint. Zero dependencies, uses fetch only.
 * Pull never writes before the cryptographic checks in applySignedDelta pass; push sends only attested receipts.
 * The bearer token is sent as a header and is never logged or placed in an error message.
 */
import { MemoryError, identifier } from '../src/memory/ledger.mjs';
import { exportSignedDelta, applySignedDelta } from '../src/memory/sync.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { purgeUsageForFact } from './usage.mjs';

export const SYNC_PATH = '/memory/sync';
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const fail = code => { throw new MemoryError(code); };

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

/** The local owner by default; `ownerId` lets a database that holds the cloud owner's ledger sync under that same signed identity. */
function syncIdentity(principal, collection, ownerId) {
  const who = principal ?? ownerPrincipal({ collections: [collection] });
  return ownerId === undefined ? who : { ...who, owner_id: ownerId };
}

/** Download a signed delta and apply it locally. Nothing is written unless every signature and chain link verifies. */
export async function pullSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, ownerId, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit, ownerId });
  const who = syncIdentity(principal, collection, ownerId);
  const query = new URLSearchParams({ collection, since_seq: String(sinceSeq), limit: String(limit) });
  const bundle = await call(fetchImpl, `${base}${SYNC_PATH}?${query}`, token);
  if (bundle.collection !== collection) fail('SYNC_TAMPERED');
  // M04: the page must answer the cursor we asked for, and an empty page never advances it (whatever last_seq claims).
  if (bundle.since_seq !== sinceSeq || !Array.isArray(bundle.entries)) fail('SYNC_TAMPERED');
  const applied = await applySignedDelta(db, who, bundle);
  if (bundle.entries.length === 0) applied.last_seq = sinceSeq;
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
  }
  return { direction: 'pull', collection, ...applied, has_more: bundle.has_more === true, remote_tip_hash: bundle.tip_hash ?? null };
}

/** Export attested receipts after `sinceSeq` and send them to the remote. The remote verifies them again. */
export async function pushSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, ownerId, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit, ownerId });
  const who = syncIdentity(principal, collection, ownerId);
  const bundle = await exportSignedDelta(db, who, { collection, since_seq: sinceSeq, limit });
  const remote = await call(fetchImpl, `${base}${SYNC_PATH}`, token, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bundle) });
  return { direction: 'push', collection, sent: bundle.entries.length, last_seq: bundle.last_seq, has_more: bundle.has_more, remote };
}

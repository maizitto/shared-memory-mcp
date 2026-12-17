/**
 * Local sync client for the Worker's /memory/sync endpoint. Zero dependencies, uses fetch only.
 * Pull never writes before the cryptographic checks in applySignedDelta pass; push sends only attested receipts.
 * The bearer token is sent as a header and is never logged or placed in an error message.
 */
import { MemoryError, identifier } from '../src/memory/ledger.mjs';
import { exportSignedDelta, applySignedDelta } from '../src/memory/sync.mjs';
import { ownerPrincipal } from './runtime.mjs';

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

function checked({ remoteUrl, token, collection, sinceSeq, limit }) {
  const base = validateRemoteUrl(remoteUrl);
  if (typeof token !== 'string' || !token || /[\r\n\0]/.test(token)) fail('INVALID_ARGUMENTS');
  identifier(collection);
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID_ARGUMENTS');
  return base;
}

async function call(fetchImpl, url, token, init = {}) {
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...init,
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...init.headers } });
  } catch { return fail('SYNC_REMOTE_UNAVAILABLE'); }
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) fail('SYNC_REMOTE_ERROR');
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
  if (!response.ok) {
    const code = typeof body?.error === 'string' && /^[A-Z_]{3,40}$/.test(body.error) ? body.error : 'SYNC_REMOTE_ERROR';
    throw new MemoryError(response.status === 401 ? 'SYNC_REMOTE_UNAUTHORIZED' : code);
  }
  if (body === null || typeof body !== 'object') fail('SYNC_REMOTE_ERROR');
  return body;
}

/** Download a signed delta and apply it locally. Nothing is written unless every signature and chain link verifies. */
export async function pullSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit });
  const who = principal ?? ownerPrincipal({ collections: [collection] });
  const query = new URLSearchParams({ collection, since_seq: String(sinceSeq), limit: String(limit) });
  const bundle = await call(fetchImpl, `${base}${SYNC_PATH}?${query}`, token);
  if (bundle.collection !== collection) fail('SYNC_TAMPERED');
  const applied = await applySignedDelta(db, who, bundle);
  return { direction: 'pull', collection, ...applied, has_more: bundle.has_more === true, remote_tip_hash: bundle.tip_hash ?? null };
}

/** Export attested receipts after `sinceSeq` and send them to the remote. The remote verifies them again. */
export async function pushSignedDelta(db, { remoteUrl, token, collection, sinceSeq = 0, limit = 100, principal, fetchImpl = fetch } = {}) {
  const base = checked({ remoteUrl, token, collection, sinceSeq, limit });
  const who = principal ?? ownerPrincipal({ collections: [collection] });
  const bundle = await exportSignedDelta(db, who, { collection, since_seq: sinceSeq, limit });
  const remote = await call(fetchImpl, `${base}${SYNC_PATH}`, token, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bundle) });
  return { direction: 'push', collection, sent: bundle.entries.length, last_seq: bundle.last_seq, has_more: bundle.has_more, remote };
}

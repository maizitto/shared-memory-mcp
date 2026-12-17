/**
 * Signed receipt sync endpoint (Worker-safe: no node:* imports). Mounted by the facade only when MEMORY_SYNC_ENABLED === 'true'.
 * GET exports a verified-by-the-receiver delta; POST applies one. All trust decisions stay in ../sync.mjs:
 * this file only authenticates the caller's principal, bounds the body and maps errors to status codes.
 */
import { MemoryError } from '../ledger.mjs';
import { exportSignedDelta, applySignedDelta } from '../sync.mjs';
import { readBody } from '../../platform/http.mjs';

export const MEMORY_SYNC_PATH = '/memory/sync';
export const MAX_SYNC_BODY = 512 * 1024;
const HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const json = (value, status = 200, extra = {}) => new Response(JSON.stringify(value), { status, headers: { ...HEADERS, ...extra } });
const STATUS = {
  FORBIDDEN: 403, SYNC_TAMPERED: 400, SYNC_UNTRUSTED_KEY: 400, KEY_REVOKED: 400, SYNC_CONFLICT: 409,
  INVALID_ARGUMENTS: 400, INVALID_IDENTIFIER: 400, NOT_FOUND: 404, SYNC_UNAUTHENTICATED_PURGE: 403,
};
const INT = /^(0|[1-9]\d{0,9})$/;

function failure(error) {
  if (error instanceof MemoryError && STATUS[error.code]) return json({ error: error.code }, STATUS[error.code]);
  return json({ error: 'SYNC_UNAVAILABLE' }, 500); // never echo storage or runtime details
}

export async function handleMemorySyncRoute(request, { db, principal, allowedOrigins = [] } = {}) {
  if (!principal) return json({ error: 'Unauthorized' }, 401);
  const origin = request.headers.get('origin');
  if (origin && !allowedOrigins.includes(origin)) return json({ error: 'Origin denied' }, 403);
  try {
    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      const args = {};
      for (const [key, value] of params) {
        if (!['collection', 'since_seq', 'limit'].includes(key) || key in args) throw new MemoryError('INVALID_ARGUMENTS');
        if (key === 'collection') args.collection = value;
        else if (INT.test(value)) args[key] = Number(value);
        else throw new MemoryError('INVALID_ARGUMENTS');
      }
      return json(await exportSignedDelta(db, principal, args));
    }
    if (request.method === 'POST') {
      const bytes = await readBody(request, MAX_SYNC_BODY);
      if (bytes === null) return json({ error: 'Request too large' }, 413);
      let body;
      try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json({ error: 'INVALID_JSON' }, 400); }
      return json(await applySignedDelta(db, principal, body));
    }
    return json({ error: 'Method not allowed' }, 405, { allow: 'GET, POST' });
  } catch (error) { return failure(error); }
}

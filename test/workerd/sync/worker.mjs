/**
 * LOOPBACK TEST HARNESS ONLY. Fictional owner, tokens and content. NEVER DEPLOY.
 * Exposes the real /memory/sync handlers over HTTP with stand-in authentication; /__admin resets state and registers keys.
 */
import { installSchema } from '../../../src/memory/schema.mjs';
import { installReviewSchema } from '../../../src/memory/review/schema.mjs';
import { registerOwnerKey, verifyCollectionChain } from '../../../src/memory/attestation.mjs';
import { handleMemorySyncRoute } from '../../../src/memory/review/sync-route.mjs';
import { handleMemoryRoute } from '../../../src/memory/review/facade.mjs';
import { hash } from '../../../src/memory/ledger.mjs';

const OWNER = 'local-owner';
const SETTINGS = { MEMORY_PUBLIC_ORIGIN: 'https://memory.example', GITHUB_OWNER_ID: '12345', GITHUB_CLIENT_ID: 'synthetic-app',
  GITHUB_CLIENT_SECRET: 'synthetic-not-a-secret', MEMORY_REVIEW_COLLECTIONS: 'shared' };
const PRINCIPALS = {
  'sync-owner': { owner_id: OWNER, subject: 'sync-owner', collections: ['shared'], scopes: ['memory:read', 'memory:approve'] },
  'sync-reader': { owner_id: OWNER, subject: 'sync-reader', collections: ['shared'], scopes: ['memory:read'] },
};
const REGISTERED_TOKEN = `pmm_${'q'.repeat(43)}`;
let syncEnabled = false;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function reset(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'memory_%'").all()).results.map(r => r.name);
  // Foreign keys decide the drop order; retry until every table (children first) is gone.
  let left = tables;
  for (let pass = 0; pass < 12 && left.length; pass++) {
    const next = [];
    for (const name of left) { try { await db.prepare(`DROP TABLE IF EXISTS ${name}`).run(); } catch { next.push(name); } }
    left = next;
  }
  if (left.length) throw new Error('reset could not drop: ' + left.join(','));
  await installSchema(db); await installReviewSchema(db);
  await db.prepare('INSERT INTO memory_clients(id,label,token_sha256,scopes,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?,?)')
    .bind('registered', 'registered', await hash(REGISTERED_TOKEN), 'memory:read', Date.now(), null).run();
  await db.prepare("INSERT INTO memory_client_grants(client_id,collection_id,scopes) VALUES('registered','shared','memory:read')").run();
  syncEnabled = false;
}

export default {
  async fetch(request, bindings) {
    const url = new URL(request.url);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return new Response('Local test only', { status: 404 });
    const env = { ...SETTINGS, DB: bindings.DB, MEMORY_REVIEW_ENABLED: 'true' };
    if (url.pathname === '/health') return json({ local_test_only: true });
    if (url.pathname === '/__admin') {
      const input = await request.json();
      if (input.action === 'reset') { await reset(env.DB); return json({ reset: true }); }
      if (input.action === 'sync') { syncEnabled = input.enabled === true; return json({ enabled: syncEnabled }); }
      if (input.action === 'register_key') {
        await registerOwnerKey(env.DB, PRINCIPALS['sync-owner'], { key_id: input.key_id, public_jwk: input.public_jwk, label: 'fictional sync key' });
        return json({ registered: true });
      }
      if (input.action === 'state') {
        const count = async t => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${t}`).first()).n;
        const text = (await env.DB.prepare('SELECT payload_json FROM memory_versions ORDER BY fact_id').all()).results.map(r => JSON.parse(r.payload_json).content);
        const { status, verified_count, unsigned_count } = await verifyCollectionChain(env.DB, OWNER, 'shared');
        return json({ facts: await count('memory_facts'), receipts: await count('memory_receipts'), attestations: await count('memory_receipt_attestations'), text, status, verified_count, unsigned_count });
      }
      return json({ error: 'unknown action' }, 400);
    }
    if (url.pathname !== '/memory/sync') return new Response(null, { status: 404 });
    const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    // Disabled, or a registered bearer client: the real facade decides (404 unless MEMORY_SYNC_ENABLED === 'true').
    if (!syncEnabled || token.startsWith('pmm_')) return handleMemoryRoute(request, { ...env, ...(syncEnabled && { MEMORY_SYNC_ENABLED: 'true' }) });
    return handleMemorySyncRoute(request, { db: env.DB, principal: PRINCIPALS[token] ?? null });
  }
};

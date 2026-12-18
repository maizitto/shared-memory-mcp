/**
 * LOOPBACK TEST HARNESS ONLY. Fictional owner, tokens and content. NEVER DEPLOY.
 * Every /memory/sync request goes through the REAL facade (src/memory/review/facade.mjs) and its bearer authentication.
 * /__admin resets state, toggles MEMORY_SYNC_ENABLED and registers owner keys.
 */
import { installSchema } from '../../../src/memory/schema.mjs';
import { installReviewSchema } from '../../../src/memory/review/schema.mjs';
import { registerOwnerKey, revokeOwnerKey, verifyCollectionChain } from '../../../src/memory/attestation.mjs';
import { handleMemoryRoute } from '../../../src/memory/review/facade.mjs';
import { hash } from '../../../src/memory/ledger.mjs';

const OWNER = 'github-12345'; // the facade's owner identity (GITHUB_OWNER_ID 12345)
const SETTINGS = { MEMORY_PUBLIC_ORIGIN: 'https://memory.example', GITHUB_OWNER_ID: '12345', GITHUB_CLIENT_ID: 'synthetic-app',
  GITHUB_CLIENT_SECRET: 'synthetic-not-a-secret', MEMORY_REVIEW_COLLECTIONS: 'shared' };
const KEY_REGISTRAR = { owner_id: OWNER, subject: 'harness', collections: ['shared'], scopes: ['memory:approve'] };
const token = c => `pmm_${c.repeat(43)}`;
// id, token, registered scopes (the ceiling), grant on "shared"
const CLIENTS = [
  ['peer', token('s'), 'memory:sync memory:read memory:approve memory:purge', 'memory:read memory:approve memory:purge'],
  ['peer-reader', token('r'), 'memory:sync memory:read', 'memory:read'],
  ['mcp-writer', token('w'), 'memory:read memory:write', 'memory:read memory:write'],
  ['mcp-reader', token('q'), 'memory:read', 'memory:read'],
];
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
  for (const [id, secret, scopes, grant] of CLIENTS) {
    await db.prepare('INSERT INTO memory_clients(id,label,token_sha256,scopes,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?,?)').bind(id, id, await hash(secret), scopes, Date.now(), null).run();
    await db.prepare('INSERT INTO memory_client_grants(client_id,collection_id,scopes) VALUES(?,?,?)').bind(id, 'shared', grant).run();
  }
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
        await registerOwnerKey(env.DB, KEY_REGISTRAR, { key_id: input.key_id, public_jwk: input.public_jwk, label: 'fictional sync key' });
        return json({ registered: true });
      }
      if (input.action === 'revoke_key') {
        return json(await revokeOwnerKey(env.DB, KEY_REGISTRAR, { key_id: input.key_id }, input.now ?? Date.now()));
      }
      if (input.action === 'legacy_revoke_key') {
        await env.DB.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=? WHERE owner_id=? AND key_id=? AND revoked_at_ms IS NULL')
          .bind(input.now, OWNER, input.key_id).run();
        return json({ legacy_revoked: true });
      }
      if (input.action === 'state') {
        const count = async t => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${t}`).first()).n;
        const text = (await env.DB.prepare('SELECT payload_json FROM memory_versions ORDER BY fact_id').all()).results.map(r => JSON.parse(r.payload_json).content);
        const { status, verified_count, unsigned_count } = await verifyCollectionChain(env.DB, OWNER, 'shared');
        return json({ facts: await count('memory_facts'), versions: await count('memory_versions'), receipts: await count('memory_receipts'),
          attestations: await count('memory_receipt_attestations'), purge_attestations: await count('memory_purge_attestations'),
          key_revocations: await count('memory_attestation_key_revocations'), text, status, verified_count, unsigned_count });
      }
      return json({ error: 'unknown action' }, 400);
    }
    if (url.pathname !== '/memory/sync') return new Response(null, { status: 404 });
    // The real facade decides: 404 unless MEMORY_SYNC_ENABLED === 'true', then bearer authentication and scopes.
    return handleMemoryRoute(request, { ...env, ...(syncEnabled && { MEMORY_SYNC_ENABLED: 'true' }) });
  }
};

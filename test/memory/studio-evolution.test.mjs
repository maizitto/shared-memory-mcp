/** Studio evolution: local sync client, auto-signing Studio actions, trust badge, evidence/drift and signing-key sections. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey, loadLocalSigner, verifyLocalDatabase } from '../../local/keys.mjs';
import { validateRemoteUrl, pullSignedDelta, pushSignedDelta } from '../../local/sync.mjs';
import { saveFactDirect, inboxApprove, deleteFactDirect } from '../../local/studio/actions.mjs';
import { registerOwnerKey } from '../../src/memory/attestation.mjs';
import { MemoryError, hash } from '../../src/memory/ledger.mjs';
import { handleMemorySyncRoute } from '../../src/memory/review/sync-route.mjs';
import { handleMemoryRoute, isMemoryRoute } from '../../src/memory/review/facade.mjs';
import { installReviewSchema } from '../../src/memory/review/schema.mjs';
import { LocalD1 } from './testkit.mjs';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import * as health from '../../local/studio/pages/health.mjs';
import * as settings from '../../local/studio/pages/settings.mjs';

const owner = ownerPrincipal({ collections: ['shared'] });
const error = code => e => e instanceof MemoryError && e.code === code;
const REMOTE = 'https://memory.example';
const TOKEN = 'synthetic-sync-token';
let dir, keysDir, open;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'studio-evolution-')); keysDir = join(dir, 'keys'); open = []; });
afterEach(async () => { for (const x of open) x.close(); await rm(dir, { recursive: true, force: true }); });

const newDb = async () => { const db = await new LocalDb(':memory:').init(); open.push(db); return db; };
const save = (db, id, content, options, expected = 0) => saveFactDirect(db, owner, { collection: 'shared', fact_id: id, content, expected_version: expected }, options);
/** A fetch that talks to the real Worker route handler over an in-memory database. */
const routeFetch = (db, { principal = owner, log } = {}) => async (url, init = {}) => {
  log?.push({ url: String(url), init });
  return handleMemorySyncRoute(new Request(url, init), { db, principal });
};
const factContent = async (db, id) => (await db.prepare('SELECT payload_json FROM memory_versions WHERE fact_id=? ORDER BY version DESC LIMIT 1').bind(id).first())?.payload_json;

/** Source database with one signed key and two signed facts; destination trusts the same public key. */
async function signedPair() {
  const A = await newDb(), B = await newDb();
  const key = await createLocalKey(A, { keysDir, label: 'fictional sync key' });
  await registerOwnerKey(B, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional sync key' });
  assert.equal((await save(A, 'color', 'The fictional team color is orange.', { keysDir })).ok, true);
  assert.equal((await save(A, 'drink', 'The fictional team drinks green tea.', { keysDir })).ok, true);
  return { A, B, key };
}

test('remote URL: https anywhere, http only on loopback, nothing with credentials, query or fragment', () => {
  assert.equal(validateRemoteUrl('https://memory.example/'), 'https://memory.example');
  assert.equal(validateRemoteUrl('https://memory.example/base/'), 'https://memory.example/base');
  for (const ok of ['http://127.0.0.1:8787', 'http://[::1]:8787', 'http://localhost:8787']) assert.doesNotThrow(() => validateRemoteUrl(ok));
  for (const bad of ['http://memory.example', 'http://10.0.0.5', 'ftp://127.0.0.1', 'file:///x', 'https://u:p@memory.example', 'https://memory.example/?a=1', 'https://memory.example/#x', 'not a url', ''])
    assert.throws(() => validateRemoteUrl(bad), error('INVALID_REMOTE_URL'), bad);
});

test('a non-loopback http remote is refused before any request is made', async () => {
  const db = await newDb(); let calls = 0;
  const fetchImpl = async () => { calls++; return new Response('{}'); };
  await assert.rejects(pullSignedDelta(db, { remoteUrl: 'http://memory.example', token: TOKEN, collection: 'shared', fetchImpl }), error('INVALID_REMOTE_URL'));
  await assert.rejects(pushSignedDelta(db, { remoteUrl: 'http://192.168.1.2', token: TOKEN, collection: 'shared', fetchImpl }), error('INVALID_REMOTE_URL'));
  assert.equal(calls, 0);
});

test('push sends the signed delta with the bearer token; the remote verifies and stores it; pull rebuilds a third copy', async () => {
  const { A, B, key } = await signedPair();
  const log = [];
  const pushed = await pushSignedDelta(A, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl: routeFetch(B, { log }) });
  assert.equal(pushed.sent, 2); assert.equal(pushed.remote.applied, 2);
  assert.equal(log[0].url, `${REMOTE}/memory/sync`); assert.equal(log[0].init.method, 'POST');
  assert.equal(log[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal((await verifyLocalDatabase(B, { collections: ['shared'] })).status, 'verified');
  assert.match(await factContent(B, 'color'), /orange/);

  // Idempotent replay.
  assert.equal((await pushSignedDelta(A, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl: routeFetch(B) })).remote.skipped, 2);

  const C = await newDb();
  await registerOwnerKey(C, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional sync key' });
  const log2 = [];
  const pulled = await pullSignedDelta(C, { remoteUrl: `${REMOTE}/`, token: TOKEN, collection: 'shared', limit: 50, fetchImpl: routeFetch(B, { log: log2 }) });
  assert.equal(pulled.applied, 2); assert.equal(pulled.last_seq, 2); assert.equal(pulled.has_more, false);
  assert.equal(log2[0].url, `${REMOTE}/memory/sync?collection=shared&since_seq=0&limit=50`);
  assert.equal((await verifyLocalDatabase(C, { collections: ['shared'] })).status, 'verified');
  assert.match(await factContent(C, 'drink'), /green tea/);
});

test('a tampered bundle is refused on pull and nothing is written', async () => {
  const { A, B } = await signedPair();
  const C = await newDb();
  const clean = await (await routeFetch(A)(`${REMOTE}/memory/sync?collection=shared&since_seq=0&limit=100`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  const forged = structuredClone(clean);
  forged.entries[1].version_row.payload_json = forged.entries[1].version_row.payload_json.replace('green tea', 'poison');
  const fetchImpl = async () => Response.json(forged);
  await registerOwnerKey(C, owner, { key_id: clean.keys[0].key_id, public_jwk: clean.keys[0].public_jwk, label: 'fictional sync key' });
  await assert.rejects(pullSignedDelta(C, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl }), error('SYNC_TAMPERED'));
  assert.equal((await C.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0);
  assert.equal((await C.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
  // A bundle for another collection than requested is also refused.
  await assert.rejects(pullSignedDelta(C, { remoteUrl: REMOTE, token: TOKEN, collection: 'aurora', fetchImpl: async () => Response.json(clean) }), error('SYNC_TAMPERED'));
});

test('remote errors map to safe codes and never include the token', async () => {
  const db = await newDb();
  const status = (code, body) => async () => new Response(JSON.stringify(body ?? {}), { status: code });
  await assert.rejects(pullSignedDelta(db, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl: status(401, { error: 'Unauthorized' }) }), error('SYNC_REMOTE_UNAUTHORIZED'));
  await assert.rejects(pushSignedDelta(db, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl: status(409, { error: 'SYNC_CONFLICT' }) }), error('SYNC_CONFLICT'));
  await assert.rejects(pullSignedDelta(db, { remoteUrl: REMOTE, token: TOKEN, collection: 'shared', fetchImpl: async () => { throw new Error(`boom ${TOKEN}`); } }),
    e => e instanceof MemoryError && e.code === 'SYNC_REMOTE_UNAVAILABLE' && !JSON.stringify(e).includes(TOKEN) && !e.message.includes(TOKEN));
  await assert.rejects(pullSignedDelta(db, { remoteUrl: REMOTE, token: 'bad\r\ntoken', collection: 'shared', fetchImpl: status(200) }), error('INVALID_ARGUMENTS'));
});

test('/memory/sync route: 401 without principal, 403 foreign origin, 403 without approve on POST, 405 elsewhere, no-store always', async () => {
  const { A, B } = await signedPair();
  const reader = { owner_id: owner.owner_id, subject: 'client:reader', scopes: ['memory:read'], collections: ['shared'] };
  const call = (principal, path, init = {}) => handleMemorySyncRoute(new Request(`${REMOTE}${path}`, init), { db: B, principal });
  const noToken = await call(null, '/memory/sync?collection=shared');
  assert.equal(noToken.status, 401); assert.equal(noToken.headers.get('cache-control'), 'no-store');
  const origin = await call(owner, '/memory/sync?collection=shared', { headers: { origin: 'https://evil.example' } });
  assert.equal(origin.status, 403);
  const bundle = await (await routeFetch(A)(`${REMOTE}/memory/sync?collection=shared`)).json();
  const denied = await call(reader, '/memory/sync', { method: 'POST', body: JSON.stringify(bundle) });
  assert.equal(denied.status, 403); assert.equal((await denied.json()).error, 'FORBIDDEN');
  assert.equal((await call(reader, '/memory/sync?collection=shared')).status, 200);
  const put = await call(owner, '/memory/sync', { method: 'PUT' });
  assert.equal(put.status, 405); assert.equal(put.headers.get('allow'), 'GET, POST'); assert.equal(put.headers.get('cache-control'), 'no-store');
  assert.equal((await call(owner, '/memory/sync', { method: 'POST', body: '{nope' })).status, 400);
  assert.equal((await call(owner, '/memory/sync', { method: 'POST', body: 'x'.repeat(512 * 1024 + 1) })).status, 413);
  assert.equal((await call(owner, '/memory/sync?collection=shared&since_seq=-1')).status, 400);
  assert.equal((await call(owner, '/memory/sync?collection=shared&bogus=1')).status, 400);
  assert.equal((await call(owner, '/memory/sync')).status, 400);
  const tampered = structuredClone(bundle); tampered.entries[0].receipt.version = 7;
  const bad = await call(owner, '/memory/sync', { method: 'POST', body: JSON.stringify(tampered) });
  assert.equal(bad.status, 400); assert.equal((await bad.json()).error, 'SYNC_TAMPERED');
});

test('facade: /memory/sync is a memory route but answers 404 unless MEMORY_SYNC_ENABLED is exactly "true"', async () => {
  assert.equal(isMemoryRoute('/memory/sync'), true);
  const db = await new LocalD1().init(); await installReviewSchema(db); open.push(db);
  const token = `pmm_${'s'.repeat(43)}`;
  db.raw.prepare('INSERT INTO memory_clients(id,label,token_sha256,scopes,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?,?)').run('reader', 'reader', await hash(token), 'memory:sync memory:read', Date.now(), null); // replica peers carry memory:sync
  db.raw.prepare("INSERT INTO memory_client_grants(client_id,collection_id,scopes) VALUES('reader','synthetic','memory:read')").run();
  const base = { DB: db, MEMORY_PUBLIC_ORIGIN: REMOTE, GITHUB_OWNER_ID: '12345', GITHUB_CLIENT_ID: 'synthetic-app', GITHUB_CLIENT_SECRET: 'synthetic-not-a-secret',
    MEMORY_REVIEW_ENABLED: 'true', MEMORY_REVIEW_COLLECTIONS: 'synthetic' };
  const get = env => handleMemoryRoute(new Request(`${REMOTE}/memory/sync?collection=synthetic`, { headers: { authorization: `Bearer ${token}` } }), env);
  for (const flag of [undefined, 'false', '1', 'TRUE']) assert.equal((await get({ ...base, MEMORY_SYNC_ENABLED: flag })).status, 404, String(flag));
  const on = await get({ ...base, MEMORY_SYNC_ENABLED: 'true' });
  assert.equal(on.status, 200); assert.equal((await on.json()).entries.length, 0);
  // an ordinary MCP client (no memory:sync) is refused even for the read-only GET
  const plain = `pmm_${'p'.repeat(43)}`;
  db.raw.prepare('INSERT INTO memory_clients(id,label,token_sha256,scopes,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?,?)').run('plain', 'plain', await hash(plain), 'memory:read memory:write', Date.now(), null);
  db.raw.prepare("INSERT INTO memory_client_grants(client_id,collection_id,scopes) VALUES('plain','synthetic','memory:read memory:write')").run();
  assert.equal((await handleMemoryRoute(new Request(`${REMOTE}/memory/sync?collection=synthetic`, { headers: { authorization: `Bearer ${plain}` } }), { ...base, MEMORY_SYNC_ENABLED: 'true' })).status, 403);
  const anonymous = await handleMemoryRoute(new Request(`${REMOTE}/memory/sync?collection=synthetic`), { ...base, MEMORY_SYNC_ENABLED: 'true' });
  assert.equal(anonymous.status, 401);
  // A registered bearer client can never approve, so it cannot apply a delta.
  const post = await handleMemoryRoute(new Request(`${REMOTE}/memory/sync`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ format: 'shared-memory-signed-delta-v1', collection: 'synthetic', owner_id: 'any', since_seq: 0, entries: [] }) }), { ...base, MEMORY_SYNC_ENABLED: 'true' });
  assert.equal(post.status, 403);
});

test('Studio actions sign new receipts when a key is available and behave as in 0.8.0 otherwise', async () => {
  const plain = await newDb();
  assert.equal((await save(plain, 'a', 'Unsigned fictional fact.')).ok, true);
  assert.equal((await save(plain, 'b', 'Another fictional fact.', { keysDir })).ok, true); // keysDir without any key
  assert.equal((await verifyLocalDatabase(plain, { collections: ['shared'] })).status, 'unsigned');

  const db = await newDb();
  await createLocalKey(db, { keysDir, label: 'studio key' });
  assert.equal((await save(db, 'a', 'Signed by keysDir.', { keysDir })).ok, true);
  assert.equal((await save(db, 'a', 'Signed by explicit signer.', { signer: await loadLocalSigner({ keysDir }) }, 1)).ok, true);
  assert.equal((await deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'a', expected_version: 2 }, { keysDir })).ok, true);
  const trust = await verifyLocalDatabase(db, { collections: ['shared'] });
  assert.equal(trust.status, 'verified'); assert.equal(trust.collections[0].verified_count, 3);

  // Mixed: an unsigned write turns the file partial, then an inbox approval with a key signs its own receipt.
  await save(db, 'b', 'Unsigned write.');
  assert.equal((await verifyLocalDatabase(db, { collections: ['shared'] })).status, 'partial');
  const t = await studio({ pages: [overview] });
  try {
    const p = await t.propose('inbox-fact', 'Approved through the inbox.');
    const out = await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
    assert.equal(out.outcome, 'saved');
    assert.equal((await verifyLocalDatabase(t.db, { collections: ['shared'] })).status, 'unsigned');
    await createLocalKey(t.db, { keysDir: join(dir, 'k2'), label: 'inbox key' });
    const q = await t.propose('inbox-fact-2', 'Approved and signed.');
    assert.equal((await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: q.proposal_id, expected_digest: q.digest }, { keysDir: join(dir, 'k2') })).outcome, 'saved');
    assert.equal((await verifyLocalDatabase(t.db, { collections: ['shared'] })).status, 'partial');
  } finally { await t.cleanup(); }
});

test('Overview shows the ledger-integrity status: verified, partial, unsigned and tampered', async () => {
  const t = await studio({ pages: [overview] });
  try {
    const page = async () => (await t.get('/')).text();
    let html = await page();
    assert.match(html, /<h2 id="trust-h">Ledger integrity<\/h2>/);
    assert.match(html, /pill-stale">no data<\/span>/);
    assert.doesNotMatch(html, /status-pill[^"]*">verified/);
    await save(t.db, 'u', 'Unsigned fictional fact.');
    html = await page();
    assert.match(html, /<h2 id="trust-h">Ledger integrity<\/h2>/); assert.match(html, /status-pill">unsigned</);
    await createLocalKey(t.db, { keysDir, label: 'overview key' });
    await save(t.db, 's', 'Signed fictional fact.', { keysDir });
    html = await page();
    assert.match(html, /status-pill pill-pending">partial</);
    // Sign the leftover receipt so the chain is complete.
    const { signReceiptsForProposals } = await import('../../local/keys.mjs');
    const ids = (await t.db.prepare('SELECT proposal_id FROM memory_receipts').all()).results.map(r => r.proposal_id);
    await signReceiptsForProposals(t.db, { collection_id: 'shared', proposalIds: ids, signer: await loadLocalSigner({ keysDir }) });
    html = await page();
    assert.match(html, /status-pill pill-current">verified</);
    assert.match(html, /2 verified receipts, 0 unsigned events, 0 verified redacted receipts, 0 verified purge events/);
    assert.doesNotMatch(html.match(/<section class="panel" aria-labelledby="trust-h">.*?<\/section>/s)[0], /style=|<script/);
    // Edit stored text behind the ledger's back (bypass triggers via a fresh payload on the same version).
    t.db.raw.exec('DROP TRIGGER IF EXISTS memory_versions_no_update');
    for (const { name } of t.db.raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='memory_versions'").all()) t.db.raw.exec(`DROP TRIGGER "${name}"`);
    t.db.raw.prepare("UPDATE memory_versions SET payload_json=replace(payload_json,'Signed','Forged') WHERE fact_id='s'").run();
    html = await page();
    assert.match(html, /status-pill pill-danger">tampered</);
  } finally { await t.cleanup(); }
});

const wrap = (page, patch) => ({ nav: page.nav, mount: (router, deps) => page.mount(router, patch(deps)) });

test('Health renders Evidence & Drift from real links and escapes hostile evidence text', async () => {
  const t = await studio({ pages: [health] });
  try {
    await t.propose('base', 'Fictional base fact.').then(p => inboxApprove(t.db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest }));
    const dep = await t.propose('dependent', 'Fictional dependent fact.', { links: [{ target_id: 'gone', type: 'depends_on' }, { target_id: 'base', type: 'contradicts' }] });
    await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: dep.proposal_id, expected_digest: dep.digest });
    const html = await (await t.get('/health?collection=shared')).text();
    assert.match(html, /Evidence &amp; Drift \(2\)/);
    assert.match(html, /Dependency drift \(1\)/); assert.match(html, /target is missing/);
    assert.match(html, /Explicit contradictions \(1\)/);
    assert.match(html, /href="\/library\/fact\/shared\/dependent"/);
  } finally { await t.cleanup(); }

  const hostile = wrap(health, deps => ({ ...deps, readModel: { ...deps.readModel, healthModel: async (...args) => {
    const model = await deps.readModel.healthModel(...args);
    model.reports[0].evidence = {
      dependency_drift: [{ fact_id: XSS, kind: XSS, target_id: XSS, reason: XSS, collection: XSS, expected_version: 1, actual_version: 2 }],
      superseded_active: [{ fact_id: XSS, target_id: XSS, target_version: XSS }], explicit_contradictions: [],
      summary: { dependency_drift: 1, superseded_active: 1, explicit_contradictions: 0 } };
    return model;
  } } }));
  const h = await studio({ pages: [hostile] });
  try {
    const html = await (await h.get('/health?collection=shared')).text();
    assert.match(html, /Evidence &amp; Drift \(2\)/); assertNoRawXss(assert, html);
  } finally { await h.cleanup(); }
});

test('Settings lists signing keys read-only, or hints at keys init; private material never appears', async () => {
  const t = await studio({ pages: [settings] });
  try {
    let html = await (await t.get('/settings')).text();
    assert.match(html, /<h2 id="keys-h">Signing keys<\/h2>/); assert.match(html, /shared-memory keys init/);
    const key = await createLocalKey(t.db, { keysDir, label: XSS });
    const m = await (await import('../../local/studio/read-model.mjs')).settingsModel(t.db, owner, { keysDir });
    assert.equal(m.keys.length, 1); assert.equal(m.keys[0].active, true); assert.equal(m.keys[0].has_local_private_key, true);
    assert.equal((await (await import('../../local/studio/read-model.mjs')).settingsModel(t.db, owner, {})).keys[0].has_local_private_key, false); // no keysDir: filesystem untouched
    const withKeys = await studio({ pages: [wrap(settings, deps => ({ ...deps, options: { ...deps.options, keysDir } }))] });
    try {
      await registerOwnerKey(withKeys.db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: XSS.slice(0, 90) });
      html = await (await withKeys.get('/settings')).text();
      assert.match(html, new RegExp(key.key_id)); assert.match(html, /status-pill pill-current">active</);
      assertNoRawXss(assert, html);
      assert.doesNotMatch(html, /"d":|private_jwk|"kty"/);
    } finally { await withKeys.cleanup(); }
  } finally { await t.cleanup(); }
});

/** Signed receipt sync in the real local Workers runtime and D1 SQLite. Fictional identities and data; no remote bindings. */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import net from 'node:net';
import { LocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey, verifyLocalDatabase } from '../../local/keys.mjs';
import { pullSignedDelta, pushSignedDelta } from '../../local/sync.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { registerOwnerKey } from '../../src/memory/attestation.mjs';
import { MemoryError } from '../../src/memory/ledger.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const owner = ownerPrincipal({ collections: ['shared'] });
const REGISTERED = `pmm_${'q'.repeat(43)}`;
let directory, child, base, logs = '', local = [];
const pause = ms => new Promise(r => setTimeout(r, ms));
const admin = async body => {
  const r = await fetch(`${base}/__admin`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { throw new Error(`admin ${body.action} -> ${r.status}: ${text.slice(0, 300)}\n${logs.slice(-1500)}`); }
};
const error = code => e => e instanceof MemoryError && e.code === code;
const newLocal = async () => { const db = await new LocalDb(':memory:').init(); local.push(db); return db; };
const save = (db, id, content, options) => saveFactDirect(db, owner, { collection: 'shared', fact_id: id, content, expected_version: 0 }, options);
const sync = (token, query = 'collection=shared', init = {}) => fetch(`${base}/memory/sync?${query}`, { ...init, headers: { ...(token && { authorization: `Bearer ${token}` }), ...init.headers }, signal: AbortSignal.timeout(10000) });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'shared-memory-sync-')); await mkdir(join(directory, 'config'), { recursive: true });
  const free = async () => { const s = net.createServer(); await new Promise((r, j) => { s.once('error', j); s.listen(0, '127.0.0.1', r); }); const { port } = s.address(); await new Promise(r => s.close(r)); return port; };
  const port = await free(), inspector = await free(); base = `http://127.0.0.1:${port}`;
  child = spawn(join(root, 'node_modules/.bin/wrangler'), ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector),
    '--config', join(root, 'test/workerd/sync/wrangler.json'), '--persist-to', join(directory, 'state')], { cwd: root, detached: true,
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', XDG_CONFIG_HOME: join(directory, 'config') }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { logs = (logs + d).slice(-16000); });
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw new Error(logs);
    try { if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).ok) return; } catch { /* starting */ }
    await pause(150);
  }
  throw new Error(`workerd startup failed: ${logs}`);
}, { timeout: 40000 });
after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    await Promise.race([exited, pause(3000)]);
    if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } await exited; }
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});
beforeEach(async () => { assert.equal((await admin({ action: 'reset' })).reset, true); for (const db of local.splice(0)) db.close(); });

async function signedLocal() {
  const db = await newLocal(), keysDir = join(directory, `keys-${local.length}-${Date.now()}`);
  const key = await createLocalKey(db, { keysDir, label: 'fictional sync key' });
  assert.equal((await save(db, 'color', 'The fictional team color is orange.', { keysDir })).ok, true);
  assert.equal((await save(db, 'drink', 'The fictional team drinks green tea.', { keysDir })).ok, true);
  await admin({ action: 'register_key', key_id: key.key_id, public_jwk: key.public_jwk });
  return { db, key };
}

test('sync is disabled (404) unless MEMORY_SYNC_ENABLED is true, even for a valid registered client', async () => {
  assert.equal((await sync('sync-owner')).status, 404);
  assert.equal((await sync(REGISTERED)).status, 404);
  const { db } = await signedLocal();
  await assert.rejects(pushSignedDelta(db, { remoteUrl: base, token: 'sync-owner', collection: 'shared' }), error('SYNC_REMOTE_ERROR'));
  assert.equal((await admin({ action: 'state' })).receipts, 0);
});

test('signed ES256 delta is pushed to D1, verified there, pulled back by a fresh local database and the chain verifies', async () => {
  await admin({ action: 'sync', enabled: true });
  const { db, key } = await signedLocal();
  const pushed = await pushSignedDelta(db, { remoteUrl: base, token: 'sync-owner', collection: 'shared' });
  assert.equal(pushed.sent, 2); assert.equal(pushed.remote.applied, 2); assert.equal(pushed.remote.last_seq, 2);
  const remote = await admin({ action: 'state' });
  assert.deepEqual([remote.facts, remote.receipts, remote.attestations, remote.status, remote.verified_count, remote.unsigned_count], [2, 2, 2, 'verified', 2, 0]);
  assert.deepEqual(remote.text, ['The fictional team color is orange.', 'The fictional team drinks green tea.']);
  assert.equal((await pushSignedDelta(db, { remoteUrl: base, token: 'sync-owner', collection: 'shared' })).remote.skipped, 2);

  const fresh = await newLocal();
  await registerOwnerKey(fresh, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional sync key' });
  const pulled = await pullSignedDelta(fresh, { remoteUrl: base, token: 'sync-owner', collection: 'shared' });
  assert.equal(pulled.applied, 2); assert.equal(pulled.has_more, false);
  assert.equal((await verifyLocalDatabase(fresh, { collections: ['shared'] })).status, 'verified');
  // A read-only registered bearer client goes through the real facade: allowed, but scoped to the facade's own owner (the harness owner differs).
  const viaFacade = await sync(REGISTERED); assert.equal(viaFacade.status, 200); assert.deepEqual((await viaFacade.json()).entries, []);
});

test('tampered bundles are refused with 400 SYNC_TAMPERED and write nothing; missing token is 401; reader cannot approve (403)', async () => {
  await admin({ action: 'sync', enabled: true });
  const { db } = await signedLocal();
  const bundle = await (await sync('sync-reader')).json(); assert.equal(bundle.entries.length, 0);
  const { exportSignedDelta } = await import('../../src/memory/sync.mjs');
  const real = await exportSignedDelta(db, owner, { collection: 'shared' });
  const forged = structuredClone(real); forged.entries[0].version_row.payload_json = forged.entries[0].version_row.payload_json.replace('orange', 'purple');
  const post = (token, body) => sync(token, '', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const bad = await post('sync-owner', forged);
  assert.equal(bad.status, 400); assert.equal((await bad.json()).error, 'SYNC_TAMPERED');
  assert.equal((await admin({ action: 'state' })).receipts, 0);
  assert.equal((await sync(null)).status, 401);
  assert.equal((await post(null, real)).status, 401);
  assert.equal((await sync('wrong-token')).status, 401);
  const forbidden = await post('sync-reader', real);
  assert.equal(forbidden.status, 403); assert.equal((await forbidden.json()).error, 'FORBIDDEN');
  assert.equal((await post(REGISTERED, real)).status, 403); // registered bearer clients never hold memory:approve
  assert.equal((await sync('sync-owner', 'collection=shared', { method: 'DELETE' })).status, 405);
  assert.equal((await admin({ action: 'state' })).receipts, 0);
  // The honest bundle still applies afterwards.
  assert.equal((await post('sync-owner', real)).status, 200);
  assert.equal((await admin({ action: 'state' })).status, 'verified');
});

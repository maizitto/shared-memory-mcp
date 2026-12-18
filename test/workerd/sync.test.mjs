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
import { pullSignedDelta, pushSignedDelta } from '../../local/sync.mjs';
import { generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, attachPurgeAttestation, verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { exportSignedDelta } from '../../src/memory/sync.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { MemoryError, proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
// The facade's owner identity: a local database syncing with it holds the ledger under this same owner id.
const CLOUD_OWNER = 'github-12345';
const owner = { owner_id: CLOUD_OWNER, subject: 'owner-review', collections: ['shared'], scopes: ['memory:read', 'memory:write', 'memory:approve', 'memory:purge'] };
const tokenOf = c => `pmm_${c.repeat(43)}`;
const PEER = tokenOf('s'), PEER_READER = tokenOf('r'), MCP_WRITER = tokenOf('w'), MCP_READER = tokenOf('q');
let directory, child, base, logs = '', local = [];
const pause = ms => new Promise(r => setTimeout(r, ms));
const admin = async body => {
  const r = await fetch(`${base}/__admin`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  try { return JSON.parse(text); } catch { throw new Error(`admin ${body.action} -> ${r.status}: ${text.slice(0, 300)}\n${logs.slice(-1500)}`); }
};
const error = code => e => e instanceof MemoryError && e.code === code;
const newLocal = async () => { const db = await new LocalDb(':memory:').init(); local.push(db); return db; };
const sync = (token, query = 'collection=shared', init = {}) => fetch(`${base}/memory/sync?${query}`, { ...init, headers: { ...(token && { authorization: `Bearer ${token}` }), ...init.headers }, signal: AbortSignal.timeout(10000) });
const post = (token, body) => sync(token, '', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
let key, clock;
const put = (db, id, content, version = 0) => ({ collection: 'shared', request_id: `${id}-v${version + 1}-${clock}`, fact_id: id, operation: 'put', expected_version: version, content,
  source: 'fictional-sync-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
async function writeSigned(db, command) {
  const p = await proposeFact(db, owner, command);
  await approveProposal(db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, owner, { collection: 'shared', proposal_id: p.proposal_id }, command.operation);
  await attachReceiptAttestation(db, { owner_id: CLOUD_OWNER, collection_id: 'shared', request_id: command.request_id, key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms: ++clock });
}
async function purgeSigned(db, fact_id) {
  await purgeFact(db, owner, { collection: 'shared', fact_id });
  return attachPurgeAttestation(db, { owner_id: CLOUD_OWNER, collection_id: 'shared', fact_id, key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms: ++clock });
}
const peer = (db, extra = {}) => ({ remoteUrl: base, token: PEER, collection: 'shared', ownerId: CLOUD_OWNER, principal: owner, ...extra });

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
beforeEach(async () => {
  assert.equal((await admin({ action: 'reset' })).reset, true); for (const db of local.splice(0)) db.close();
  key = await generateOwnerKeyPair(); clock = Date.now() + 60000; // signing time is after key registration
});

async function signedLocal() {
  const db = await newLocal();
  await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional sync key' });
  await writeSigned(db, put(db, 'color', 'The fictional team color is orange.'));
  await writeSigned(db, put(db, 'drink', 'The fictional team drinks green tea.'));
  await admin({ action: 'register_key', key_id: key.key_id, public_jwk: key.public_jwk });
  return db;
}

test('sync is disabled (404) unless MEMORY_SYNC_ENABLED is true, even for a valid sync peer', async () => {
  assert.equal((await sync(PEER)).status, 404);
  assert.equal((await sync(MCP_READER)).status, 404);
  const db = await signedLocal();
  await assert.rejects(pushSignedDelta(db, peer(db)), error('SYNC_REMOTE_ERROR'));
  assert.equal((await admin({ action: 'state' })).receipts, 0);
});

test('H2: a sync peer round-trips through the real facade; ordinary MCP clients are refused with 403', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  const pushed = await pushSignedDelta(db, peer(db));
  assert.equal(pushed.sent, 2); assert.equal(pushed.remote.applied, 2); assert.equal(pushed.remote.last_seq, 2);
  const remote = await admin({ action: 'state' });
  assert.deepEqual([remote.facts, remote.receipts, remote.attestations, remote.status, remote.verified_count, remote.unsigned_count], [2, 2, 2, 'verified', 2, 0]);
  assert.deepEqual(remote.text, ['The fictional team color is orange.', 'The fictional team drinks green tea.']);
  assert.equal((await pushSignedDelta(db, peer(db))).remote.skipped, 2);

  const fresh = await newLocal();
  await registerOwnerKey(fresh, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional sync key' });
  const pulled = await pullSignedDelta(fresh, peer(fresh));
  assert.equal(pulled.applied, 2); assert.equal(pulled.has_more, false);
  assert.equal((await verifyCollectionChain(fresh, CLOUD_OWNER, 'shared')).status, 'verified');

  // A normal MCP client (writer or reader) is authenticated but has no memory:sync: 403 on both verbs, nothing written.
  const bundle = await exportSignedDelta(db, owner, { collection: 'shared' });
  for (const token of [MCP_WRITER, MCP_READER]) {
    const get = await sync(token); assert.equal(get.status, 403); assert.equal((await get.json()).error, 'FORBIDDEN');
    assert.equal((await post(token, bundle)).status, 403);
  }
  // The client library does not smuggle an MCP bearer through either
  await assert.rejects(pushSignedDelta(db, peer(db, { token: MCP_WRITER })), error('FORBIDDEN'));
});

test('tampered bundles are refused with 400 SYNC_TAMPERED and write nothing; missing token is 401; a read-only peer cannot approve (403)', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  const bundle = await (await sync(PEER_READER)).json(); assert.equal(bundle.entries.length, 0);
  const real = await exportSignedDelta(db, owner, { collection: 'shared' });
  const forged = structuredClone(real); forged.entries[0].version_row.payload_json = forged.entries[0].version_row.payload_json.replace('orange', 'purple');
  const bad = await post(PEER, forged);
  assert.equal(bad.status, 400); assert.equal((await bad.json()).error, 'SYNC_TAMPERED');
  assert.equal((await admin({ action: 'state' })).receipts, 0);
  assert.equal((await sync(null)).status, 401);
  assert.equal((await post(null, real)).status, 401);
  assert.equal((await sync('wrong-token')).status, 401);
  const forbidden = await post(PEER_READER, real);
  assert.equal(forbidden.status, 403); assert.equal((await forbidden.json()).error, 'FORBIDDEN');
  assert.equal((await sync(PEER, 'collection=shared', { method: 'DELETE' })).status, 405);
  assert.equal((await admin({ action: 'state' })).receipts, 0);
  // The honest bundle still applies afterwards.
  assert.equal((await post(PEER, real)).status, 200);
  assert.equal((await admin({ action: 'state' })).status, 'verified');
});

test('C1/H1 over HTTP: only a signed purge event erases text on D1; an unsigned tombstone is refused (403) and a later purge converges', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  assert.equal((await pushSignedDelta(db, peer(db))).remote.applied, 2);
  // purged locally, never signed: the redacted receipt travels without any purge event
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'color' });
  const unsigned = await exportSignedDelta(db, owner, { collection: 'shared' });
  const refused = await post(PEER, unsigned);
  assert.equal(refused.status, 403); assert.equal((await refused.json()).error, 'SYNC_UNAUTHENTICATED_PURGE');
  assert.equal((await admin({ action: 'state' })).versions, 2);
  // now sign the purge: an authenticated event that advances the unified seq
  const p = await attachPurgeAttestation(db, { owner_id: CLOUD_OWNER, collection_id: 'shared', fact_id: 'color', key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms: ++clock });
  assert.equal(p.seq, 3);
  const delta = await exportSignedDelta(db, owner, { collection: 'shared', since_seq: 2 });
  assert.equal(delta.entries[0].kind, 'purge');
  // the remote is already at seq 2: it receives seq 3 and ends with one version, chain verified
  const applied = await pushSignedDelta(db, peer(db, { sinceSeq: 2 }));
  assert.equal(applied.remote.applied, 1);
  const state = await admin({ action: 'state' });
  assert.deepEqual([state.versions, state.purge_attestations, state.status], [1, 1, 'verified']);
  assert.deepEqual(state.text, ['The fictional team drinks green tea.']);
});

test('real D1: sequence revocation rejects later backdated sync entries while old history stays verified', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  const pushed = await pushSignedDelta(db, peer(db));
  assert.equal(pushed.remote.applied, 2);
  const revoked = await admin({ action: 'revoke_key', key_id: key.key_id, now: Date.now() + 120000 });
  assert.equal(revoked.revocation_mode, 'sequence');
  assert.equal(revoked.already_revoked, false);
  assert.equal(revoked.thresholds.find(t => t.collection_id === 'shared').cutoff_seq, 2);
  assert.equal((await admin({ action: 'state' })).status, 'verified');

  // A later link signed with a backdated timestamp by the revoked key is rejected before any D1 write.
  await writeSigned(db, put(db, 'color', 'The fictional team color is now blue.', 1));
  const delta = await exportSignedDelta(db, owner, { collection: 'shared', since_seq: 2 });
  assert.equal(delta.entries.length, 1);
  const rejected = await post(PEER, delta);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, 'KEY_REVOKED');
  const state = await admin({ action: 'state' });
  assert.deepEqual([state.versions, state.receipts, state.status], [2, 2, 'verified']);

  // Replaying the old verified prefix is still accepted idempotently after revocation.
  const replay = await post(PEER, await exportSignedDelta(db, owner, { collection: 'shared', since_seq: 0, limit: 2 }));
  assert.equal(replay.status, 200);
  assert.equal((await admin({ action: 'state' })).status, 'verified');
});

test('real D1: unsigned bundle key metadata cannot relax a local legacy revocation', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  const revokeAt = clock; // r1 signed at clock-1 (< revokeAt), r2 signed at clock (>= revokeAt)
  await admin({ action: 'legacy_revoke_key', key_id: key.key_id, now: revokeAt });
  const delta = await exportSignedDelta(db, owner, { collection: 'shared' });
  const baseline = await post(PEER, structuredClone(delta));
  assert.equal(baseline.status, 400);
  assert.equal((await baseline.json()).error, 'KEY_REVOKED');
  assert.equal((await admin({ action: 'state' })).receipts, 0);

  const tampered = structuredClone(delta);
  const tipHash = tampered.entries.at(-1).chain_hash;
  for (const k of tampered.keys ?? []) if (k.key_id === key.key_id) {
    Object.assign(k, { seq_revocation: 1, revocation_at_ms: revokeAt + 1000, threshold: { collection_id: 'shared', cutoff_seq: 2, cutoff_hash: tipHash } });
  }
  const relaxed = await post(PEER, tampered);
  assert.equal(relaxed.status, 400);
  assert.equal((await relaxed.json()).error, 'KEY_REVOKED');
  const state = await admin({ action: 'state' });
  assert.deepEqual([state.receipts, state.key_revocations], [0, 0]);
});

test('N1/N3 over HTTP: an empty D1 replica takes a purge page by page (limit=1) with redacted receipts that carry a purge_proof', async () => {
  await admin({ action: 'sync', enabled: true });
  const db = await signedLocal();
  await purgeSigned(db, 'color'); // seq 3: the redacted receipt of 'color' is at seq 1, its signed purge 2 pages later
  const first = await exportSignedDelta(db, owner, { collection: 'shared', limit: 1 });
  assert.equal(first.entries[0].purged, true); assert.equal(first.entries[0].receipt.actor, 'purged'); assert.ok(first.entries[0].purge_proof);
  const evil = structuredClone(first); evil.entries[0].receipt.actor = 'evil';
  const refused = await post(PEER, evil);
  assert.equal(refused.status, 400); assert.equal((await refused.json()).error, 'SYNC_TAMPERED');
  let since = 0;
  for (let page = 0; page < 5; page++) {
    const r = await pushSignedDelta(db, peer(db, { sinceSeq: since, limit: 1 }));
    since = r.last_seq;
    if (!r.has_more) break;
  }
  assert.equal(since, 3);
  const state = await admin({ action: 'state' });
  assert.deepEqual([state.versions, state.purge_attestations, state.status], [1, 1, 'verified']);
});

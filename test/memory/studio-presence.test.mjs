/** Studio P4 HTTP integration: fictional subprocess, software-only ES256 key, native SQLite. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LOCAL_OWNER, openLocalDb } from '../../local/db.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { startStudioServer } from '../../local/studio-server.mjs';
import { approveAndWrite, proposeFact } from '../../src/memory/ledger.mjs';
import { generateOwnerKeyPair, registerOwnerKey, revokeOwnerKey, verifyFactAttestation } from '../../src/memory/attestation.mjs';

const collections = ['shared', 'fictional'];
const owner = ownerPrincipal({ collections });
const writer = assistantPrincipal({ collections, client: 'fictional-studio' });
const fakeSource = `
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
const jwk = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { crv, kty, x, y } = jwk;
const sha = text => createHash('sha256').update(text).digest('hex');
const key_fingerprint = sha(JSON.stringify({ crv, kty, x, y }));
const key = createPrivateKey({ format: 'jwk', key: jwk });
const send = result => console.log(JSON.stringify({ format: 'shared-memory-presence-signer-v1', ...result }));
const authorization_id = 'e'.repeat(32);
let authorized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  const answer = once(process, 'message');
  process.send({ op: req.op, request: req });
  const [decision] = await answer;
  if (decision === 'cancel') { send({ ok: false, code: 'USER_CANCELLED' }); continue; }
  if (req.op === 'authorize' && !authorized && sha(req.proposal_payload) === req.proposal_digest) {
    authorized = true;
    send({ ok: true, authorization_id, digest_prefix: req.proposal_digest.slice(0, 12),
      expires_at_ms: Date.now() + 120000, key_fingerprint });
  } else if (req.op === 'sign' && authorized && req.authorization_id === authorization_id) {
    authorized = false;
    const signature_digest = sha(req.envelope);
    const signature = sign('sha256', Buffer.from(signature_digest), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    send({ ok: true, signature_digest, signature });
  } else send({ ok: false, code: 'INVALID_REQUEST' });
}
`;

async function setup(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-presence-'));
  const db = await openLocalDb(join(dir, 'memory.sqlite'));
  let server;
  const children = [];
  t.after(async () => {
    await server?.close();
    for (const child of children) if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const pair = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional software key' });
  const helper = join(dir, 'helper.mjs'), keyPath = join(dir, 'fictional-key.json');
  await writeFile(helper, fakeSource);
  await writeFile(keyPath, JSON.stringify(pair.private_jwk), { mode: 0o600 });
  const events = new EventEmitter();
  const invocations = [];
  const presence = {
    command: process.execPath, args: [helper, keyPath],
    expectedKey: { key_id: pair.key_id, public_jwk: pair.public_jwk },
    presenceTimeoutMs: 4000, signTimeoutMs: 4000,
    spawnImpl(command, args, options) {
      invocations.push({ command, args });
      assert.equal(command, process.execPath);
      assert.deepEqual(args, [helper, keyPath]);
      const child = spawn(command, args, { ...options, stdio: [...options.stdio, 'ipc'] });
      children.push(child);
      child.on('message', data => events.emit(data.op, { child, request: data.request }));
      return child;
    },
    ...overrides.presence
  };
  server = await startStudioServer(db, {
    explicitCollections: collections, openBrowser: false, log: () => {}, handleSigint: false,
    ...overrides.server, presence
  });
  const boot = await fetch(server.openUrl, { redirect: 'manual' });
  assert.equal(boot.status, 303);
  const cookie = boot.headers.get('set-cookie').split(';')[0];
  const get = path => fetch(`${server.origin}${path}`, { headers: { cookie } });
  const post = (path, fields = {}, headers = {}) => fetch(`${server.origin}${path}`, {
    method: 'POST', redirect: 'manual', headers: { cookie, origin: server.origin, ...headers },
    body: new URLSearchParams({ csrf: server.app.csrf, ...fields })
  });
  const propose = (fact_id, collection = 'shared') => proposeFact(db, writer, {
    collection, fact_id, operation: 'put', expected_version: 0,
    content: `Fictional proposal ${fact_id}`, source: 'fixture', observed_at: '2020-01-01'
  });
  const input = p => ({ collection: p.command.collection, proposal_id: p.proposal_id, expected_digest: p.digest });
  const next = async op => (await once(events, op, { signal: AbortSignal.timeout(10000) }))[0];
  const approve = (p, extra = {}) => post('/inbox/approve', { ...input(p), ...extra });
  const snapshot = () => Object.fromEntries(db.raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(({ name }) => [name, db.raw.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
  const verified = p => verifyFactAttestation(db, LOCAL_OWNER, p.command.collection, p.command.fact_id, 1);
  return { db, server, pair, children, invocations, get, post, propose, input, approve, next, snapshot, verified };
}

async function response(pending, status, pattern) {
  const res = await pending;
  const text = await res.text();
  assert.equal(res.status, status, text);
  if (pattern) assert.match(text, pattern);
  return text;
}

test('one lease covers authorization, commit, signing and cleanup; a second tab is not queued', async t => {
  const h = await setup(t);
  const p = await h.propose('alpha'), q = await h.propose('beta', 'fictional');
  const before = h.snapshot();
  const inbox = await response(h.get('/inbox'), 200, /Requests are not queued/);
  assert.doesNotMatch(inbox, /action="\/inbox\/(?:approve-all|edit)"/);
  const authorizing = h.next('authorize');
  const pending = h.approve(p, { command: '/not-the-helper', helper: '/not-the-helper', provider: 'untrusted' });
  const a = await authorizing;
  assert.equal(JSON.parse(a.request.proposal_payload).fact_id, 'alpha');
  assert.equal(a.request.proposal_digest, p.digest);
  await response(h.approve(q, { csrf: 'invalid' }), 403, /Request not allowed/);
  await response(h.approve(q), 409, /was not queued/);
  await response(h.post('/inbox/reject', h.input(p)), 409, /was not queued/);
  assert.deepEqual(h.snapshot(), before);
  assert.equal(h.invocations.length, 1);

  const signing = h.next('sign');
  a.child.send('confirm');
  const s = await signing;
  assert.equal(s.child, a.child);
  assert.equal(h.snapshot().memory_receipts.length, 1);
  assert.equal(h.snapshot().memory_receipt_attestations.length, 0);
  await response(h.approve(q), 409, /was not queued/);
  s.child.send('confirm');
  await response(pending, 303);
  assert.ok(a.child.exitCode != null || a.child.signalCode != null);
  assert.equal((await h.verified(p)).status, 'verified');
  assert.equal(h.invocations.length, 1);
  await response(h.approve(p), 409, /no longer available/);
  await response(h.approve(q, { expected_digest: '0'.repeat(64) }), 409, /no longer available/);

  const nextAuth = h.next('authorize');
  const retry = h.approve(q);
  const b = await nextAuth;
  assert.notEqual(b.child, a.child);
  assert.equal(b.request.proposal_digest, q.digest);
  const nextSign = h.next('sign');
  b.child.send('confirm');
  (await nextSign).child.send('confirm');
  await response(retry, 303);
  assert.equal((await h.verified(q)).status, 'verified');
  assert.equal(h.snapshot().memory_local_signing_failures.length, 0);
});

test('batch, edit, direct Library writes and purge are refused; invalid configuration never falls back', async t => {
  const h = await setup(t);
  const p = await h.propose('unsupported');
  const before = h.snapshot();
  for (const path of ['/inbox/edit', '/inbox/approve-all', '/library/save', '/library/delete', '/library/purge/confirm']) {
    await response(h.post(path, { ...h.input(p), content: 'Fictional edited text' }), 409, /single unedited approval/);
  }
  await response(h.post('/inbox/approve', h.input(p), { origin: 'http://example.invalid' }), 403, /Request not allowed/);
  await response(h.post('/inbox/approve', h.input(p), { cookie: 'invalid' }), 403, /one-time link/);
  assert.deepEqual(h.snapshot(), before);
  assert.equal(h.invocations.length, 0);
  const invalid = await setup(t, { presence: { command: 'ambiguous-on-path' } });
  const candidate = await invalid.propose('bad-config');
  const unchanged = invalid.snapshot();
  await response(invalid.approve(candidate), 503, /not configured correctly/);
  assert.deepEqual(invalid.snapshot(), unchanged);
  assert.equal(invalid.invocations.length, 0);
});

test('after authorization the proposal and key must still be current; no stale approval is committed', async t => {
  const h = await setup(t);
  const p = await h.propose('external-decision'), q = await h.propose('revoked-during-presence');
  const first = h.next('authorize');
  const pending = h.approve(p);
  const a = await first;
  // An independent owner command has won. This request must not claim its receipt.
  await approveAndWrite(h.db, owner, { collection: 'shared', items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
  const afterExternal = h.snapshot();
  a.child.send('confirm');
  const refusal = await response(pending, 409, /changed during presence/);
  assert.doesNotMatch(refusal, /Saved.*signing failed/);
  assert.deepEqual(h.snapshot(), afterExternal);

  const second = h.next('authorize');
  const retry = h.approve(q);
  const b = await second;
  await revokeOwnerKey(h.db, owner, { key_id: h.pair.key_id });
  const revoked = h.snapshot();
  b.child.send('confirm');
  await response(retry, 409, /signing key was revoked/);
  assert.deepEqual(h.snapshot(), revoked);
  await response(h.approve(q), 409, /signing key was revoked/);
  assert.equal(h.invocations.length, 2);
  assert.deepEqual(h.snapshot(), revoked);
});

test('CSRF-protected lock and server close abort an active prompt without touching the ledger', async t => {
  for (const close of [false, true]) {
    const h = await setup(t);
    const p = await h.propose(close ? 'close' : 'lock');
    const before = h.snapshot();
    const starting = h.next('authorize');
    const pending = h.approve(p);
    const { child } = await starting;
    await response(h.post('/lock', { csrf: 'bad' }), 403, /Request not allowed/);
    const closing = close ? h.server.close() : response(h.post('/lock'), 303);
    await response(pending, 409, /confirmation was cancelled/);
    await closing;
    assert.ok(child.exitCode != null || child.signalCode != null);
    assert.deepEqual(h.snapshot(), before);
    if (!close) await response(h.approve(p), 409, /blocked for this Studio session/);
    assert.equal(h.invocations.length, 1);
  }
});

test('cancellation and phase timeouts distinguish no write from saved unsigned', async t => {
  const h = await setup(t, { presence: { presenceTimeoutMs: 900, signTimeoutMs: 600 } });
  const p = await h.propose('phase-timeout');
  const before = h.snapshot();
  let ready = h.next('authorize');
  let pending = h.approve(p);
  (await ready).child.send('cancel');
  await response(pending, 409, /confirmation was cancelled/);
  assert.deepEqual(h.snapshot(), before);

  ready = h.next('authorize');
  pending = h.approve(p);
  await ready;
  await response(pending, 503, /confirmation timed out/);
  assert.deepEqual(h.snapshot(), before);

  ready = h.next('authorize');
  pending = h.approve(p);
  const signReady = h.next('sign');
  (await ready).child.send('confirm');
  await signReady;
  await response(pending, 500, /Saved phase-timeout.*record is unsigned.*No automatic retry/);
  assert.equal(h.snapshot().memory_receipts.length, 1);
  assert.equal(h.snapshot().memory_receipt_attestations.length, 0);
  assert.equal(h.snapshot().memory_local_signing_failures.length, 1);
  assert.equal((await h.verified(p)).status, 'unsigned');
  await response(h.approve(p), 409, /no longer available/);
  assert.equal(h.invocations.length, 3);
  assert.ok(h.children.every(child => child.exitCode != null || child.signalCode != null));
});

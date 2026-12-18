import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyLocalTrustAnchor, openTrustAnchorStore } from '../../local/trust-anchors.mjs';
import { publicKeyFingerprint } from '../../src/memory/attestation.mjs';

// Public P-256 generator point, not an operator key. Fingerprint fixed separately
// from the implementation, over {"crv":"P-256","kty":"EC","x":…,"y":…}.
const publicJwk = Object.freeze({
  kty: 'EC', crv: 'P-256',
  x: 'axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY',
  y: 'T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU'
});
const fingerprint = 'c71d01700fb0328870f1ab580c939eea9786328764946db04470655c732f9743';
const keyId = 'k-c71d01700fb0328870f1ab58';
const ownerId = 'fictional-owner';
const query = { ownerId, keyId, fingerprint };
const input = { ownerId, keyId, publicJwk, expectedFingerprint: fingerprint };
const sha = text => createHash('sha256').update(text).digest('hex');
const confirmPresence = ({ payload, digest }) => {
  assert.equal(sha(payload), digest);
  return { confirmed: true, digest };
};
const explicit = { ...input, confirmPresence };
const absent = { status: 'absent', anchored: false };
const matched = { status: 'matched', anchored: true };
const code = reason => ({ status: 'error', anchored: false, reason });

function dbAt(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE fictional_key (owner TEXT, key_id TEXT, jwk TEXT)');
    db.prepare('INSERT INTO fictional_key VALUES (?, ?, ?)').run(ownerId, keyId, JSON.stringify(publicJwk));
  } finally { db.close(); }
}

function setup(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'memory-anchors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keysDir = join(root, 'keys'), dbPath = join(root, 'memory.sqlite');
  const path = join(keysDir, 'anchors.json');
  mkdirSync(keysDir, { mode: 0o700 });
  dbAt(dbPath);
  const open = () => openTrustAnchorStore({ dbPath, keysDir });
  return { root, dbPath, keysDir, path, open, store: open() };
}

test('canonical fingerprint, private persistence, binding to owner, reopen and no TOFU', async t => {
  const { keysDir, path, open, store } = setup(t);
  assert.equal(await publicKeyFingerprint(publicJwk), fingerprint);
  assert.deepEqual(store.lookupAnchor(query), absent);
  assert.deepEqual(readdirSync(keysDir), []);
  const saved = await store.anchorKey({
    ...input,
    confirmPresence(request) {
      assert.equal(Object.isFrozen(request), true);
      const { format, operation, owner_id, key_id, fingerprint: shown, instance_id, nonce } = JSON.parse(request.payload);
      assert.deepEqual({ format, operation, owner_id, key_id, shown },
        { format: 'shared-memory-anchor-operation-v1', operation: 'anchor', owner_id: ownerId, key_id: keyId, shown: fingerprint });
      assert.match(instance_id, /^[0-9a-f]{64}$/);
      assert.match(nonce, /^[0-9a-f]{64}$/);
      assert.equal(request.signal.aborted, false);
      return confirmPresence(request);
    }
  });
  assert.deepEqual(saved, { status: 'anchored', owner_id: ownerId, key_id: keyId, fingerprint });
  assert.deepEqual(readdirSync(keysDir), ['anchors.json']);
  assert.equal(statSync(keysDir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(open().lookupAnchor(query), matched);
  assert.deepEqual(open().lookupAnchor({ ...query, ownerId: 'other-owner' }), absent);
  assert.deepEqual(open().lookupAnchor({ ...query, fingerprint: `${fingerprint.slice(0, -1)}0` }),
    { status: 'mismatch', anchored: false });
  assert.deepEqual(open().lookupAnchor({ ...query, fingerprint: 'not-hex' }), code('ANCHOR_INVALID_BINDING'));
  assert.deepEqual(open().lookupAnchor({ ...query, ownerId: '../other-owner' }), code('INVALID_IDENTIFIER'));
});

test('no presence attempt with malformed inputs or fingerprint disagreement', async t => {
  const { store, path } = setup(t);
  let calls = 0;
  const provider = () => { calls++; };
  for (const [override, error] of [
    [{ expectedFingerprint: undefined }, 'ANCHOR_INVALID_FINGERPRINT'],
    [{ expectedFingerprint: `${fingerprint}\n` }, 'ANCHOR_INVALID_FINGERPRINT'],
    [{ expectedFingerprint: 'a'.repeat(64) }, 'ANCHOR_FINGERPRINT_MISMATCH'],
    [{ ownerId: 'owner\n' }, 'INVALID_IDENTIFIER'],
    [{ keyId: `k-${'0'.repeat(24)}` }, 'ANCHOR_INVALID_BINDING'],
    [{ keyId: '../anchors' }, 'ANCHOR_INVALID_BINDING'],
    [{ publicJwk: { ...publicJwk, d: 'not-secret' } }, 'ANCHOR_INVALID_PUBLIC_KEY'],
    [{ publicJwk: { ...publicJwk, x: 'A'.repeat(43) } }, 'ANCHOR_INVALID_PUBLIC_KEY'],
    [{ publicJwk: { ...publicJwk, x: `${publicJwk.x.slice(0, -1)}Z` } }, 'ANCHOR_INVALID_PUBLIC_KEY']
  ]) await assert.rejects(store.anchorKey({ ...input, ...override, confirmPresence: provider }), { code: error });
  assert.equal(calls, 0);
  assert.equal(existsSync(path), false);
});

test('denial, missing provider, wrong digest, provider failure and replay cannot write', async t => {
  const { keysDir, store, path } = setup(t);
  for (const [provider, error] of [
    [undefined, 'ANCHOR_PRESENCE_UNAVAILABLE'],
    [() => true, 'ANCHOR_PRESENCE_NOT_CONFIRMED'],
    [({ digest }) => ({ confirmed: false, digest }), 'ANCHOR_PRESENCE_NOT_CONFIRMED'],
    [() => ({ confirmed: true, digest: '0'.repeat(64) }), 'ANCHOR_PRESENCE_NOT_CONFIRMED'],
    [({ digest }) => ({ confirmed: true, digest, extra: true }), 'ANCHOR_PRESENCE_NOT_CONFIRMED'],
    [() => { throw new Error('injected provider failure'); }, 'ANCHOR_PRESENCE_FAILED']
  ]) {
    await assert.rejects(store.anchorKey({ ...input, confirmPresence: provider }), { code: error });
    assert.deepEqual(readdirSync(keysDir), []);
  }
  let oldAnswer;
  await store.anchorKey({ ...input, confirmPresence(req) { return oldAnswer = confirmPresence(req); } });
  const bytes = readFileSync(path);
  let nextDigest;
  await assert.rejects(store.anchorKey({
    ...input, confirmPresence(req) { nextDigest = req.digest; return oldAnswer; }
  }), { code: 'ANCHOR_PRESENCE_NOT_CONFIRMED' });
  assert.notEqual(nextDigest, oldAnswer.digest);
  assert.deepEqual(readFileSync(path), bytes);
});

test('presence timeout aborts the provider and a late confirmation cannot publish', async t => {
  const { store, path } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers(), late = Promise.withResolvers();
  const pending = store.anchorKey({ ...input, confirmPresence(req) {
    entered.resolve(req);
    return late.promise;
  } });
  const req = await entered.promise;
  const rejected = assert.rejects(pending, { code: 'ANCHOR_PRESENCE_TIMEOUT' });
  t.mock.timers.tick(120_000);
  await rejected;
  assert.equal(req.signal.aborted, true);
  late.resolve(confirmPresence(req));
  assert.equal(existsSync(path), false);
  assert.deepEqual(store.lookupAnchor(query), absent);
});

test('offline verification does not consult the store until a local signature is verified', async t => {
  const { store } = setup(t);
  const trust = { trusted: true, signature: { status: 'verified', key_id: keyId, key_fingerprint: fingerprint } };
  const view = (bundle, mode = 'advisory') => applyLocalTrustAnchor(bundle, { mode, store, ownerId });
  assert.equal(view(trust).anchor_status, 'absent');
  assert.equal(view(trust).trusted, true);
  assert.equal(view(trust).trusted_anchored, false);
  await store.anchorKey(explicit);
  assert.deepEqual(view(trust, 'strict'), {
    trusted: true, signature: { ...trust.signature, anchored: true },
    anchored: true, anchor_status: 'matched', trusted_anchored: true
  });
  assert.equal(view({ ...trust, trusted: false }).trusted_anchored, false);
  assert.equal(view({ ...trust, trusted: false }).anchored, true);
  assert.equal(view({ ...trust, signature: { ...trust.signature, key_fingerprint: 'x' } }).anchor_status, 'error');
  for (const [mode, status] of [['off', 'verified'], ['advisory', 'not_checked'], ['strict', 'tampered'], ['strict', 'purged']]) {
    const result = applyLocalTrustAnchor({
      ...trust, anchored: true, anchor_reason: 'old', signature: { ...trust.signature, status, anchored: true }
    }, { mode, ownerId, store: { lookupAnchor() { assert.fail('must not inspect store'); } } });
    assert.equal(result.anchored, false);
    assert.equal(result.signature.anchored, false);
    assert.equal(result.anchor_status, 'not_checked');
    assert.equal(result.trusted_anchored, false);
    assert.equal(Object.hasOwn(result, 'anchor_reason'), false);
  }
});

test('identical restored keys do not inherit pins with reused keysDir, including at the old dbPath', async t => {
  const { dbPath, keysDir, path, root, open, store } = setup(t);
  await store.anchorKey(explicit);
  const copy = join(root, 'restored.sqlite');
  dbAt(copy); // logical reconstruction, same owner/key data, fresh database identity
  const db = new DatabaseSync(copy, { readOnly: true });
  try { assert.equal(db.prepare('SELECT jwk FROM fictional_key').get().jwk, JSON.stringify(publicJwk)); }
  finally { db.close(); }
  assert.deepEqual(openTrustAnchorStore({ keysDir, dbPath: copy }).lookupAnchor(query), absent);
  renameSync(copy, dbPath);
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INSTANCE_CHANGED'));
  const restored = open();
  assert.deepEqual(restored.lookupAnchor(query), absent);
  await assert.rejects(restored.anchorKey(input), { code: 'ANCHOR_PRESENCE_UNAVAILABLE' });
  await restored.anchorKey(explicit);
  assert.deepEqual(open().lookupAnchor(query), matched);
  assert.equal(JSON.parse(readFileSync(path)).entries.length, 2);

  const copiedKeys = join(root, 'copied-keys');
  mkdirSync(copiedKeys, { mode: 0o700 });
  copyFileSync(path, join(copiedKeys, 'anchors.json'));
  assert.deepEqual(openTrustAnchorStore({ keysDir: copiedKeys, dbPath }).lookupAnchor(query), absent);
});

test('permissions, links, special type and malformed/oversize JSON fail closed', async t => {
  const { root, dbPath, keysDir, open, store, path } = setup(t);
  chmodSync(keysDir, 0o755);
  assert.throws(open, { code: 'ANCHOR_INSECURE_PATH' });
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INSECURE_PATH'));
  chmodSync(keysDir, 0o700);
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  assert.throws(() => openTrustAnchorStore({ dbPath, keysDir: join(alias, 'keys') }), { code: 'ANCHOR_SYMLINK' });
  assert.throws(() => openTrustAnchorStore({ dbPath: join(alias, 'memory.sqlite'), keysDir }), { code: 'ANCHOR_SYMLINK' });
  symlinkSync(join(root, 'missing'), path);
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_SYMLINK'));
  await assert.rejects(store.anchorKey(explicit), { code: 'ANCHOR_SYMLINK' });
  rmSync(path);
  mkdirSync(path, { mode: 0o700 });
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INSECURE_STORE'));
  rmSync(path, { recursive: true });
  await store.anchorKey(explicit);
  const copy = readFileSync(path, 'utf8');
  chmodSync(path, 0o644);
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INSECURE_STORE'));
  chmodSync(path, 0o600);
  linkSync(path, join(root, 'hardlink'));
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INSECURE_STORE'));
  rmSync(join(root, 'hardlink'));
  for (const broken of [
    copy.slice(0, -3), copy.replace('"format":', '"format":"other","format":'),
    copy.replace('"entries":', '"future":true,"entries":'), copy.replace('fictional-owner', '../other'),
    copy.replace(/\[(.*)\]/, '[$1,$1]'), `${copy} `, ' '.repeat(256 * 1024 + 1)
  ]) {
    writeFileSync(path, broken);
    assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_INVALID_STORE'));
    await assert.rejects(store.anchorKey(explicit), { code: 'ANCHOR_INVALID_STORE' });
    assert.equal(readFileSync(path, 'utf8'), broken);
  }
});

test('replacement during a presence await refuses publishing into a different database or keystore', async t => {
  for (const which of ['db', 'keys']) {
    const { dbPath, keysDir, open, store, path } = setup(t);
    await assert.rejects(store.anchorKey({ ...input, async confirmPresence(req) {
      if (which === 'db') {
        dbAt(`${dbPath}.replacement`);
        renameSync(`${dbPath}.replacement`, dbPath);
      } else {
        renameSync(keysDir, `${keysDir}.old`);
        mkdirSync(keysDir, { mode: 0o700 });
      }
      return confirmPresence(req);
    } }), { code: which === 'db' ? 'ANCHOR_INSTANCE_CHANGED' : 'ANCHOR_KEYSTORE_CHANGED' });
    assert.equal(existsSync(path), false);
    assert.deepEqual(open().lookupAnchor(query), absent);
  }
});

test('a known store replaced during confirmation is not silently rewritten', async t => {
  const { path, store } = setup(t);
  await store.anchorKey(explicit);
  await assert.rejects(store.anchorKey({
    ...input,
    ownerId: 'another-owner',
    confirmPresence(req) {
      copyFileSync(path, `${path}.copy`);
      renameSync(`${path}.copy`, path);
      return confirmPresence(req);
    }
  }), { code: 'ANCHOR_STORE_CHANGED' });
  assert.deepEqual(store.lookupAnchor(query), matched);
  assert.deepEqual(store.lookupAnchor({ ...query, ownerId: 'another-owner' }), absent);
});

test('interleaved confirmations merge independent bindings; duplicate requests and lock contention are safe', async t => {
  const { keysDir, open, store, path } = setup(t);
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  const pending = store.anchorKey({ ...input, async confirmPresence(req) {
    entered.resolve();
    await proceed.promise;
    return confirmPresence(req);
  } });
  await entered.promise;
  const second = open();
  try { await second.anchorKey({ ...explicit, ownerId: 'another-owner' }); }
  finally { proceed.resolve(); }
  assert.equal((await pending).status, 'anchored');
  assert.deepEqual(open().lookupAnchor(query), matched);
  assert.deepEqual(open().lookupAnchor({ ...query, ownerId: 'another-owner' }), matched);
  const original = readFileSync(path);
  assert.equal((await second.anchorKey(explicit)).status, 'already_anchored');
  const lock = join(keysDir, '.anchors.lock');
  mkdirSync(lock, { mode: 0o700 }); // another process' write reservation
  await assert.rejects(store.anchorKey({ ...explicit, ownerId: 'blocked-owner' }), { code: 'ANCHOR_STORE_BUSY' });
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(store.lookupAnchor(query), matched);
  assert.equal(existsSync(lock), true);
});

test('an absent keysDir is read-only and not silently bound to a later directory', async t => {
  const { root, dbPath } = setup(t);
  const keysDir = join(root, 'not-set-up');
  const store = openTrustAnchorStore({ dbPath, keysDir });
  assert.deepEqual(store.lookupAnchor(query), absent);
  await assert.rejects(store.anchorKey(explicit), { code: 'ANCHOR_KEYSTORE_MISSING' });
  assert.equal(existsSync(keysDir), false);
  mkdirSync(keysDir, { mode: 0o700 });
  assert.deepEqual(store.lookupAnchor(query), code('ANCHOR_KEYSTORE_CHANGED'));
  assert.deepEqual(openTrustAnchorStore({ dbPath, keysDir }).lookupAnchor(query), absent);
});

/** H2: CLI peer onboarding with independent fingerprint verification, distinct key identities and revocation/owner negatives. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { loadLocalSigner } from '../../local/keys.mjs';
import { exportSignedDelta, applySignedDelta } from '../../src/memory/sync.mjs';
import { verifyCollectionChain, publicKeyFingerprint } from '../../src/memory/attestation.mjs';
import { MemoryError } from '../../src/memory/ledger.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const COL = 'shared';

let dir, home;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'peer-onboard-'));
  home = join(dir, 'home');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const runCli = (args, extraEnv = {}) => spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args], {
  encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: home, SHARED_MEMORY_KEY_PASSPHRASE: '', ...extraEnv }
});
const owner = () => ownerPrincipal({ collections: [COL] });
const error = code => e => e instanceof MemoryError && e.code === code;

test('H2: CLI exports and trusts public keys by fingerprint; distinct identities sync; wrong owner, tampering and revocation negatives hold', async () => {
  const dbA = join(dir, 'a.sqlite'), dbB = join(dir, 'b.sqlite'), dbC = join(dir, 'c.sqlite');
  const keysA = join(dir, 'keys-a'), keysB = join(dir, 'keys-b'), keysC = join(dir, 'keys-c');

  let res = runCli(['--db', dbA, '--keys-dir', keysA, 'keys', 'init', '--no-passphrase', '--label', 'device-a']);
  assert.equal(res.status, 0, res.stderr);
  res = runCli(['--db', dbB, '--keys-dir', keysB, 'keys', 'init', '--no-passphrase', '--label', 'device-b']);
  assert.equal(res.status, 0, res.stderr);
  res = runCli(['--db', dbC, '--keys-dir', keysC, 'keys', 'init', '--no-passphrase', '--label', 'device-c']);
  assert.equal(res.status, 0, res.stderr);
  const listA = JSON.parse(runCli(['--db', dbA, '--keys-dir', keysA, 'keys', 'list', '--json']).stdout);
  const listB = JSON.parse(runCli(['--db', dbB, '--keys-dir', keysB, 'keys', 'list', '--json']).stdout);
  const keyA = listA[0].key_id, keyB = listB[0].key_id;

  // A signs the first fact with key A.
  let db = await openLocalDb(dbA);
  try {
    const signerA = await loadLocalSigner({ keysDir: keysA });
    await setFactDirect(db, { collection: COL, fact_id: 'peer.a1', content: 'Fictional alpha first fact.' }, owner(), { signer: signerA });
  } finally { db.close(); }

  // Export public onboarding record via CLI: no private material, mode 0600, full independent fingerprint.
  const pubA = join(dir, 'pub-a.json');
  res = runCli(['--db', dbA, '--keys-dir', keysA, '--owner-id', 'local-owner', 'keys', 'export-public', keyA, '--out', pubA]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal((await stat(pubA)).mode & 0o777, 0o600);
  const rawA = await readFile(pubA, 'utf8');
  assert.doesNotMatch(rawA, /"d"|private_jwk/);
  const recordA = JSON.parse(rawA);
  assert.equal(recordA.key_id, keyA);
  assert.equal(recordA.fingerprint, await publicKeyFingerprint(recordA.public_jwk));

  // Wrong fingerprint is refused before any registration.
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'trust', '--public-key', pubA, '--fingerprint', '0'.repeat(64), '--json']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /FINGERPRINT_MISMATCH/);
  assert.equal(JSON.parse(runCli(['--db', dbB, '--keys-dir', keysB, 'keys', 'list', '--json']).stdout).length, 1);

  // Malformed/private public-key records are refused.
  const badRecord = join(dir, 'private.json');
  await writeFile(badRecord, JSON.stringify({ format: 'shared-memory-public-key-v1', key_id: keyA, public_jwk: { ...recordA.public_jwk, d: 'fictional-private' } }));
  res = runCli(['--db', dbB, '--keys-dir', keysB, 'keys', 'trust', '--public-key', badRecord, '--fingerprint', recordA.fingerprint]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /INVALID_PUBLIC_KEY/);

  // Correct explicit fingerprint registers the peer key without changing the local active key or grants.
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'trust', '--public-key', pubA, '--fingerprint', recordA.fingerprint, '--label', 'peer device A', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const trustedA = JSON.parse(res.stdout);
  assert.equal(trustedA.owner_id, 'local-owner');
  assert.equal(trustedA.fingerprint, recordA.fingerprint);
  assert.equal(trustedA.already_registered, false);
  const listB2 = JSON.parse(runCli(['--db', dbB, '--keys-dir', keysB, 'keys', 'list', '--json']).stdout);
  assert.deepEqual(listB2.map(k => k.key_id).sort(), [keyA, keyB].sort());
  assert.equal(listB2.find(k => k.key_id === keyB).active, true);

  // Trusting under another owner does not authorize local-owner sync: owner binding is preserved.
  res = runCli(['--db', dbC, '--keys-dir', keysC, '--owner-id', 'other-owner', 'keys', 'trust', '--public-key', pubA, '--fingerprint', recordA.fingerprint, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const dbAOpen = await openLocalDb(dbA);
  let deltaA;
  try { deltaA = await exportSignedDelta(dbAOpen, owner(), { collection: COL }); } finally { dbAOpen.close(); }
  let dbC1 = await openLocalDb(dbC);
  try { await assert.rejects(applySignedDelta(dbC1, owner(), deltaA), error('SYNC_UNTRUSTED_KEY')); } finally { dbC1.close(); }

  // B applies A's signed delta using the CLI-onboarded key; verify chain is valid.
  db = await openLocalDb(dbB);
  try {
    const applied = await applySignedDelta(db, owner(), deltaA);
    assert.equal(applied.applied, 1);
    assert.equal((await verifyCollectionChain(db, 'local-owner', COL)).status, 'verified');
  } finally { db.close(); }

  // Export B's public key and trust it on A (mutual distinct identities).
  const pubB = join(dir, 'pub-b.json');
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'export-public', keyB, '--out', pubB]);
  assert.equal(res.status, 0, res.stderr);
  const recordB = JSON.parse(await readFile(pubB, 'utf8'));
  res = runCli(['--db', dbA, '--keys-dir', keysA, '--owner-id', 'local-owner', 'keys', 'trust', '--public-key', pubB, '--fingerprint', recordB.fingerprint]);
  assert.equal(res.status, 0, res.stderr);

  // B signs a second fact with its own distinct key; A accepts and verifies a chain with two keys.
  db = await openLocalDb(dbB);
  try {
    const signerB = await loadLocalSigner({ keysDir: keysB });
    await setFactDirect(db, { collection: COL, fact_id: 'peer.b1', content: 'Fictional beta second fact.' }, owner(), { signer: signerB });
    const deltaB = await exportSignedDelta(db, owner(), { collection: COL, since_seq: 1 });
    assert.equal(deltaB.entries.length, 1);
    assert.equal(deltaB.entries[0].attestation.key_id, keyB);
    const dbA2 = await openLocalDb(dbA);
    try {
      const applied = await applySignedDelta(dbA2, owner(), deltaB);
      assert.equal(applied.applied, 1);
      const chainA = await verifyCollectionChain(dbA2, 'local-owner', COL);
      assert.equal(chainA.status, 'verified');
      assert.equal(chainA.verified_count, 2);
    } finally { dbA2.close(); }
  } finally { db.close(); }

  // Re-trusting the same record is idempotent.
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'trust', '--public-key', pubA, '--fingerprint', recordA.fingerprint, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).already_registered, true);

  // Revoking peer key A on B keeps existing history verifiable, blocks later key-A receipts, and re-trust does not un-revoke.
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'revoke', keyA, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const revokedAt = JSON.parse(res.stdout).revoked_at_ms;
  assert.ok(revokedAt > 0);
  db = await openLocalDb(dbB);
  try { assert.equal((await verifyCollectionChain(db, 'local-owner', COL)).status, 'verified'); } finally { db.close(); }
  res = runCli(['--db', dbB, '--keys-dir', keysB, '--owner-id', 'local-owner', 'keys', 'trust', '--public-key', pubA, '--fingerprint', recordA.fingerprint, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const again = JSON.parse(res.stdout);
  assert.equal(again.already_registered, true);
  assert.equal(again.revoked_at_ms, revokedAt);

  db = await openLocalDb(dbA);
  try {
    const signerA = await loadLocalSigner({ keysDir: keysA });
    await new Promise(resolve => setTimeout(resolve, 5));
    await setFactDirect(db, { collection: COL, fact_id: 'peer.a2', content: 'Fictional alpha after revocation.' }, owner(), { signer: signerA });
    const laterDelta = await exportSignedDelta(db, owner(), { collection: COL, since_seq: 2 });
    assert.equal(laterDelta.entries.length, 1);
    const dbB4 = await openLocalDb(dbB);
    try { await assert.rejects(applySignedDelta(dbB4, owner(), laterDelta), error('KEY_REVOKED')); } finally { dbB4.close(); }
  } finally { db.close(); }
});

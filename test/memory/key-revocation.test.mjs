/** Owner-bound sequence revocation, legacy explicit revocations, sync/export/restore and signing races. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalD1, writer } from './testkit.mjs';
import { proposeFact, approveProposal, commitProposal, hash, MemoryError } from '../../src/memory/ledger.mjs';
import { RETENTION_SCHEMA, purgeFact } from '../../src/memory/retention.mjs';
import {
  ATTESTATION_ALG, GENESIS_HASH, generateOwnerKeyPair, registerOwnerKey, listOwnerKeys, revokeOwnerKey,
  attachReceiptAttestation, attachPurgeAttestation, verifyCollectionChain, verifyFactAttestation,
  computeChainHash, computePurgeChainHash, receiptEnvelope, purgeEnvelope, signEnvelope, signChainHash,
  keyUsableForAttestation
} from '../../src/memory/attestation.mjs';
import { exportSignedDelta, applySignedDelta } from '../../src/memory/sync.mjs';
import { createLocalContext, handleLine } from '../../local/runtime.mjs';
import { exportVerifiableCollection, validateVerifiableExport, restoreVerifiableCollection, canonicalVerifiable } from '../../src/memory/recovery/verifiable.mjs';

const OWNER = 'owner-demo', COL = 'shared', COL2 = 'other';
const actor = writer();
const writerPrincipal = { owner_id: OWNER, subject: 'client-write', collections: [COL, COL2], scopes: ['memory:read', 'memory:write'] };
const owner = { owner_id: OWNER, subject: 'owner-review', collections: [COL, COL2], scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export', 'memory:restore'] };
const error = code => e => e instanceof MemoryError && e.code === code;
let db, kp, k2;

const put = (request_id, fact_id, content, expected_version = 0, collection = COL) => ({ collection, request_id, fact_id, operation: 'put', expected_version, content,
  source: 'fictional-revocation-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
async function commit(db, command, principal = writerPrincipal) {
  const p = await proposeFact(db, principal, command);
  await approveProposal(db, owner, { collection: command.collection, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, principal, { collection: command.collection, proposal_id: p.proposal_id }, command.operation);
  return command.request_id;
}
const receiptRow = (db, request_id) => db.raw.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?').get(OWNER, COL, request_id);
const sign = (db, request_id, signed_at_ms = 1000, key = kp, collection = COL) => attachReceiptAttestation(db, { owner_id: OWNER, collection_id: collection, request_id, key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms });
async function forgeReceipt(db, request_id, key, signed_at_ms) {
  const receipt = receiptRow(db, request_id);
  const tip = db.raw.prepare('SELECT seq,chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? ORDER BY seq DESC LIMIT 1').get(OWNER, COL) ?? { seq: 0, chain_hash: GENESIS_HASH };
  const seq = tip.seq + 1, prev_hash = tip.chain_hash;
  const chain_hash = await computeChainHash(receipt, prev_hash);
  const envelope = receiptEnvelope({ chain_hash, prev_hash, seq, key_id: key.key_id, alg: ATTESTATION_ALG, signed_at_ms }, receipt);
  const signature_b64 = await signEnvelope(key.private_jwk, envelope);
  db.raw.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(OWNER, COL, request_id, seq, prev_hash, chain_hash, key.key_id, ATTESTATION_ALG, signature_b64, signed_at_ms);
  return { seq, chain_hash };
}
async function forgePurge(db, fact_id, key, signed_at_ms) {
  const purge = db.raw.prepare('SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?').get(OWNER, COL, fact_id);
  const tip = db.raw.prepare('SELECT seq,chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? ORDER BY seq DESC LIMIT 1').get(OWNER, COL) ?? { seq: 0, chain_hash: GENESIS_HASH };
  const seq = tip.seq + 1, prev_hash = tip.chain_hash;
  const chain_hash = await computePurgeChainHash(purge, prev_hash);
  const envelope = purgeEnvelope({ chain_hash, seq, key_id: key.key_id, alg: ATTESTATION_ALG, signed_at_ms });
  const signature_b64 = await signEnvelope(key.private_jwk, envelope);
  db.raw.prepare(`INSERT INTO memory_purge_attestations(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(OWNER, COL, fact_id, purge.last_version, purge.purged_by, purge.purged_at_ms, seq, prev_hash, chain_hash, key.key_id, ATTESTATION_ALG, signature_b64, signed_at_ms);
  return { seq, chain_hash };
}

beforeEach(async () => {
  db = await new LocalD1().init();
  for (const sql of RETENTION_SCHEMA) await db.prepare(sql).run();
  kp = await generateOwnerKeyPair();
  k2 = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional primary key' }, 500);
  await registerOwnerKey(db, owner, { key_id: k2.key_id, public_jwk: k2.public_jwk, label: 'fictional unused key' }, 500);
});
afterEach(() => db.close());

test('owner-bound sequence revocation captures every collection tip including purge and unused keys, atomically and idempotently', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1');
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2');
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 1200 });
  await commit(db, put('o1', 'other-fact', 'Fictional other collection note.', 0, COL2));
  await sign(db, 'o1', 1300, kp, COL2);
  await commit(db, put('other-note', 'another', 'Fictional other key note.', 0, COL2));
  await sign(db, 'other-note', 1400, kp, COL2);

  const revoked = await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 9000);
  assert.equal(revoked.revocation_mode, 'sequence');
  assert.equal(revoked.already_revoked, false);
  assert.equal(revoked.revoked_at_ms, 9000);
  assert.deepEqual(revoked.thresholds.map(t => [t.collection_id, t.cutoff_seq]), [[COL2, 2], [COL, 3]]);
  const sharedTip = db.raw.prepare('SELECT chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? AND seq=3').get(OWNER, COL).chain_hash;
  assert.equal(revoked.thresholds.find(t => t.collection_id === COL).cutoff_hash, sharedTip);
  assert.deepEqual(await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 10000), { ...revoked, already_revoked: true });

  // Concurrent revocations converge on one threshold snapshot.
  const k3 = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: k3.key_id, public_jwk: k3.public_jwk, label: 'fictional concurrent key' });
  const [a, b] = await Promise.all([revokeOwnerKey(db, owner, { key_id: k3.key_id }, 11000), revokeOwnerKey(db, owner, { key_id: k3.key_id }, 11001)]);
  assert.equal(new Set([a.revoked_at_ms, b.revoked_at_ms]).size, 1);
  assert.deepEqual(a.thresholds, b.thresholds);
  assert.deepEqual(a.thresholds.map(t => [t.collection_id, t.cutoff_seq]), [[COL2, 2], [COL, 3]]);
  assert.equal([a.already_revoked, b.already_revoked].filter(v => !v).length, 1);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
  assert.equal((await verifyCollectionChain(db, OWNER, COL2)).status, 'verified');
});

test('backdated signatures beyond a sequence cutoff are rejected while valid history stays verified', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, k2);
  const revoked = await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 5000);
  assert.equal(revoked.thresholds.find(t => t.collection_id === COL).cutoff_seq, 1);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1)).status, 'verified');

  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2', 6000, kp);
  await commit(db, put('r3', 'fact-c', 'Fictional gamma note.'));
  const forged = await forgeReceipt(db, 'r3', k2, 1000); // backdated before revocation, but seq 3 > cutoff 1
  assert.equal(forged.seq, 3);
  const verdict = await verifyCollectionChain(db, OWNER, COL);
  assert.equal(verdict.status, 'tampered');
  assert.ok(verdict.issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 3));
  const point = await verifyFactAttestation(db, OWNER, COL, 'fact-c', 1);
  assert.equal(point.status, 'tampered');
  assert.equal(point.reason, 'KEY_REVOKED');
  // A hash mismatch at the cutoff position itself is rejected too.
  db.raw.prepare('UPDATE memory_attestation_revocation_thresholds SET cutoff_hash=? WHERE owner_id=? AND key_id=? AND collection_id=?')
    .run('f'.repeat(64), OWNER, k2.key_id, COL);
  assert.ok((await verifyCollectionChain(db, OWNER, COL)).issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 1));
});

test('purge events count toward the sequence cutoff and purge signatures beyond it are rejected', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  const purge = await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 1100 });
  assert.equal(purge.seq, 2);
  const revoked = await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 5000);
  const threshold = revoked.thresholds.find(t => t.collection_id === COL);
  assert.equal(threshold.cutoff_seq, 2);
  assert.equal(threshold.cutoff_hash, purge.chain_hash);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
  await commit(db, put('r3', 'fact-b', 'Fictional beta note.'));
  await assert.rejects(sign(db, 'r3', 6000, kp), error('KEY_REVOKED'));
  const later = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: later.key_id, public_jwk: later.public_jwk, label: 'later key' }, 500);
  await sign(db, 'r3', 6000, later);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-b' });
  const forged = await forgePurge(db, 'fact-b', kp, 1000);
  assert.equal(forged.seq, 4);
  const verdict = await verifyCollectionChain(db, OWNER, COL);
  assert.equal(verdict.status, 'tampered');
  assert.ok(verdict.issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 4));
});

test('legacy explicitly revoked keys remain time-revoked, are marked legacy, and never invent sequence thresholds', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, k2);
  // Simulate an older database: explicit revoked_at_ms without a sequence revocation marker.
  db.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=2000 WHERE owner_id=? AND key_id=?').run(OWNER, k2.key_id);
  const listed = (await listOwnerKeys(db, OWNER)).find(k => k.key_id === k2.key_id);
  assert.equal(listed.revocation_mode, 'legacy_time');
  assert.equal(listed.thresholds, undefined);
  const repeat = await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 9000);
  assert.equal(repeat.already_revoked, true);
  assert.equal(repeat.revocation_mode, 'legacy_time');
  assert.deepEqual(repeat.thresholds, []);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_key_revocations WHERE owner_id=? AND key_id=?').get(OWNER, k2.key_id).n, 0);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');

  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await forgeReceipt(db, 'r2', k2, 3000); // after legacy revoked_at -> rejected by time
  assert.ok((await verifyCollectionChain(db, OWNER, COL)).issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 2));
  assert.equal(keyUsableForAttestation({ revoked_at_ms: 2000 }, null, null, { signed_at_ms: 1999 }), true);
  assert.equal(keyUsableForAttestation({ revoked_at_ms: 2000 }, null, null, { signed_at_ms: 2000 }), false);
  assert.equal(keyUsableForAttestation({ revoked_at_ms: 2000 }, { seq_revocation: 1 }, null, { seq: 1, chain_hash: GENESIS_HASH, signed_at_ms: 1 }), false);
});

test('sync rejects replayed backdated entries beyond cutoff while idempotent old history is accepted', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2', 1100, kp);
  const oldDelta = await exportSignedDelta(db, owner, { collection: COL });

  const replica = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await replica.prepare(sql).run();
    await registerOwnerKey(replica, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional replica key' }, 500);
    await applySignedDelta(replica, owner, oldDelta);
    await revokeOwnerKey(replica, owner, { key_id: kp.key_id }, 9000);
    const replay = await applySignedDelta(replica, owner, oldDelta);
    assert.equal(replay.skipped, 2);
    assert.equal((await verifyCollectionChain(replica, OWNER, COL)).status, 'verified');

    // Source signs a new link with a backdated timestamp: the receiver cutoff must still reject it.
    await commit(db, put('r3', 'fact-c', 'Fictional gamma note.'));
    await sign(db, 'r3', 1000, kp);
    const newDelta = await exportSignedDelta(db, owner, { collection: COL, since_seq: 2 });
    assert.equal(newDelta.entries.length, 1);
    await assert.rejects(applySignedDelta(replica, owner, newDelta), error('KEY_REVOKED'));
    assert.equal((await replica.prepare('SELECT COUNT(*) n FROM memory_receipts WHERE request_id=?').bind('r3').first()).n, 0);
    assert.equal((await verifyCollectionChain(replica, OWNER, COL)).status, 'verified');
  } finally { replica.close(); }
});

test('a signature finishing after concurrent revocation is never stored (signing race)', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  const slow = async digest => {
    await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 9000);
    return signChainHash(kp.private_jwk, digest);
  };
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: 'r2', key_id: kp.key_id, signer: slow, signed_at_ms: 1000 }), error('KEY_REVOKED'));
  assert.equal(receiptRow(db, 'r2').request_id, 'r2');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM memory_receipt_attestations WHERE request_id=?').get('r2').n, 0);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'partial'); // r1 signed, r2 remains unsigned (never forged)
});

test('verifiable export and restore preserve sequence revocations and reject tampering', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2', 1100, kp);
  const revoked = await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 9000);
  const archive = await exportVerifiableCollection(db, owner, { collection: COL }, 1000);
  assert.deepEqual(archive.key_revocations, [{ key_id: kp.key_id, revoked_at_ms: 9000, seq_revocation: 1 }]);
  assert.deepEqual(archive.revocation_thresholds, [{ key_id: kp.key_id, collection_id: COL, cutoff_seq: 2, cutoff_hash: revoked.thresholds.find(t => t.collection_id === COL).cutoff_hash }]);
  const summary = await validateVerifiableExport(owner, archive);
  assert.equal(summary.verified_count, 2);
  assert.equal(summary.tip_seq, 2);

  const tampered = structuredClone(archive);
  tampered.revocation_thresholds[0].cutoff_hash = 'f'.repeat(64);
  await assert.rejects(validateVerifiableExport(owner, tampered), error('INVALID_VERIFIABLE_EXPORT'));
  tampered.sha256 = await hash(canonicalVerifiable(tampered));
  await assert.rejects(validateVerifiableExport(owner, tampered), error('INVALID_VERIFIABLE_EXPORT'));
  const missingMarker = structuredClone(archive);
  delete missingMarker.key_revocations;
  missingMarker.sha256 = await hash(canonicalVerifiable(missingMarker));
  await assert.rejects(validateVerifiableExport(owner, missingMarker), error('INVALID_VERIFIABLE_EXPORT'));

  const target = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await target.prepare(sql).run();
    await restoreVerifiableCollection(target, owner, archive, 2000);
    assert.equal((await verifyCollectionChain(target, OWNER, COL)).status, 'verified');
    const stored = (await listOwnerKeys(target, OWNER)).find(k => k.key_id === kp.key_id);
    assert.equal(stored.revocation_mode, 'sequence');
    assert.deepEqual(stored.thresholds.map(t => [t.collection_id, t.cutoff_seq]), [[COL, 2]]);
    await commit(target, put('r3', 'fact-c', 'Fictional gamma note.'));
    await forgeReceipt(target, 'r3', kp, 1000);
    const verdict = await verifyCollectionChain(target, OWNER, COL);
    assert.equal(verdict.status, 'tampered');
    assert.ok(verdict.issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 3));
  } finally { target.close(); }
});

test('strict local reads refuse forged post-revocation signatures and keep valid history readable', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  const context = createLocalContext(db, { client: 'fictional-strict', collections: [COL], attestationMode: 'strict' });
  context.principal = { owner_id: OWNER, subject: 'connection:fictional-strict', scopes: ['memory:read'], collections: [COL] };
  const call = async id => {
    const out = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: COL, id } } }), context);
    return JSON.parse(out).result;
  };
  assert.equal((await call('fact-a')).structuredContent.attestation.status, 'verified');
  await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 5000);
  assert.equal((await call('fact-a')).structuredContent.attestation.status, 'verified');
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await forgeReceipt(db, 'r2', kp, 1000);
  const blocked = await call('fact-b');
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error, 'TAMPERED_RECORD');
  assert.equal(blocked.structuredContent.reason, 'KEY_REVOKED');
});

test('export and sync never expose revocation thresholds of other collections to reduced-grant principals', async () => {
  await commit(db, put('s1', 'secret-a', 'Fictional shared note.'));
  await sign(db, 's1', 1000, kp);
  await commit(db, put('o1', 'secret-o', 'Fictional other note.', 0, COL2));
  await attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL2, request_id: 'o1', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 1100 });
  await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 5000);
  const reducedExport = { owner_id: OWNER, subject: 'reduced-export', grants: { [COL]: ['memory:export'] } };
  const reducedRead = { owner_id: OWNER, subject: 'reduced-read', grants: { [COL]: ['memory:read'] } };
  const archive = await exportVerifiableCollection(db, reducedExport, { collection: COL }, 1000);
  assert.deepEqual(archive.revocation_thresholds.map(t => t.collection_id), [COL]);
  assert.equal(JSON.stringify(archive).includes(COL2), false, 'other collection thresholds must not appear in the archive');
  const delta = await exportSignedDelta(db, reducedRead, { collection: COL });
  assert.equal(delta.keys.length, 1);
  assert.equal(delta.keys[0].threshold.collection_id, COL);
  assert.equal(JSON.stringify(delta).includes(COL2), false, 'other collection thresholds must not appear in sync metadata');
  // A reduced-grant principal cannot export the other collection itself.
  await assert.rejects(exportVerifiableCollection(db, reducedExport, { collection: COL2 }, 1000), error('FORBIDDEN'));
  await assert.rejects(exportSignedDelta(db, reducedRead, { collection: COL2 }), error('FORBIDDEN'));
  assert.deepEqual(archive.revocation_thresholds.map(t => t.cutoff_seq), [1]);
  assert.deepEqual(delta.keys[0].threshold.cutoff_seq, 1);
});

test('missing or invalid cutoff_hash fails closed in chain verification, point reads, sync replay and export validation', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2', 1100, kp);
  await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 5000);
  const archive = await exportVerifiableCollection(db, owner, { collection: COL }, 1000);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { requireLatestHead: false })).status, 'verified');
  const update = value => db.raw.prepare('UPDATE memory_attestation_revocation_thresholds SET cutoff_hash=? WHERE owner_id=? AND key_id=? AND collection_id=?')
    .run(value, OWNER, kp.key_id, COL);
  for (const invalid of ['', 'not-a-64-hex-hash', 'a'.repeat(63)]) {
    update(invalid);
    const verdict = await verifyCollectionChain(db, OWNER, COL);
    assert.equal(verdict.status, 'tampered');
    assert.ok(verdict.issues.some(i => i.code === 'KEY_REVOKED' && i.seq === 1), `seq 1 must fail closed for ${JSON.stringify(invalid)}`);
    assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { requireLatestHead: false })).reason, 'KEY_REVOKED');
  }
  assert.equal(keyUsableForAttestation({ revoked_at_ms: 5000 }, { seq_revocation: 1 }, { cutoff_seq: 2 }, { seq: 1, chain_hash: 'a'.repeat(64), signed_at_ms: 1000 }), false);
  assert.equal(keyUsableForAttestation({ revoked_at_ms: 5000 }, { seq_revocation: 1 }, { cutoff_seq: 2, cutoff_hash: '' }, { seq: 1, chain_hash: 'a'.repeat(64), signed_at_ms: 1000 }), false);
  update(archive.revocation_thresholds[0].cutoff_hash);
  assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');

  // Export validation closes on missing or malformed cutoff_hash, even when rehashed.
  const missing = structuredClone(archive);
  delete missing.revocation_thresholds[0].cutoff_hash;
  missing.sha256 = await hash(canonicalVerifiable(missing));
  await assert.rejects(validateVerifiableExport(owner, missing), error('INVALID_VERIFIABLE_EXPORT'));
  const malformed = structuredClone(archive);
  malformed.revocation_thresholds[0].cutoff_hash = 'not-hex';
  malformed.sha256 = await hash(canonicalVerifiable(malformed));
  await assert.rejects(validateVerifiableExport(owner, malformed), error('INVALID_VERIFIABLE_EXPORT'));

  // Sync replay fails closed if the receiver's stored cutoff_hash is missing/invalid.
  const replica = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await replica.prepare(sql).run();
    await registerOwnerKey(replica, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional threshold replica' }, 500);
    const delta = await exportSignedDelta(db, owner, { collection: COL, since_seq: 0 });
    await applySignedDelta(replica, owner, delta);
    await revokeOwnerKey(replica, owner, { key_id: kp.key_id }, 9000);
    replica.raw.prepare('UPDATE memory_attestation_revocation_thresholds SET cutoff_hash=? WHERE owner_id=? AND key_id=? AND collection_id=?')
      .run('bad', OWNER, kp.key_id, COL);
    await assert.rejects(applySignedDelta(replica, owner, delta), error('KEY_REVOKED'));
  } finally { replica.close(); }
});

test('R1: unsigned bundle key metadata can never relax a local legacy revocation (receipts and purge proofs)', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note signed after revocation.'));
  await sign(db, 'r2', 3000, kp);
  const delta = await exportSignedDelta(db, owner, { collection: COL });
  const tip = db.raw.prepare('SELECT seq,chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? ORDER BY seq DESC LIMIT 1').get(OWNER, COL);
  const replica = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await replica.prepare(sql).run();
    await registerOwnerKey(replica, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional replica key' }, 500);
    replica.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=2000 WHERE owner_id=? AND key_id=?').run(OWNER, kp.key_id);
    await assert.rejects(applySignedDelta(replica, owner, structuredClone(delta)), error('KEY_REVOKED'));
    assert.equal(replica.raw.prepare('SELECT COUNT(*) n FROM memory_receipts').get().n, 0);

    const tampered = structuredClone(delta);
    for (const key of tampered.keys ?? []) if (key.key_id === kp.key_id) {
      Object.assign(key, { seq_revocation: 1, revocation_at_ms: 9999, threshold: { collection_id: COL, cutoff_seq: tip.seq, cutoff_hash: tip.chain_hash } });
    }
    await assert.rejects(applySignedDelta(replica, owner, tampered), error('KEY_REVOKED'));
    assert.equal(replica.raw.prepare('SELECT COUNT(*) n FROM memory_receipts').get().n, 0);
    assert.equal(replica.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_key_revocations').get().n, 0);
    assert.equal(replica.raw.prepare('SELECT revoked_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').get(OWNER, kp.key_id).revoked_at_ms, 2000);
  } finally { replica.close(); }

  // Purge proof path: local legacy revocation must also veto an embedded purge attestation after the time cutoff.
  const source = await new LocalD1().init();
  const proofReplica = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) { await source.prepare(sql).run(); await proofReplica.prepare(sql).run(); }
    for (const d of [source, proofReplica]) await registerOwnerKey(d, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional proof key' }, 500);
    const p = await proposeFact(source, writerPrincipal, put('p1', 'fact-purge', 'Fictional purge proof note.'));
    await approveProposal(source, owner, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
    await commitProposal(source, writerPrincipal, { collection: COL, proposal_id: p.proposal_id }, 'put');
    await attachReceiptAttestation(source, { owner_id: OWNER, collection_id: COL, request_id: 'p1', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 1000 });
    await purgeFact(source, owner, { collection: COL, fact_id: 'fact-purge' });
    const purgeAtt = await attachPurgeAttestation(source, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-purge', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 3000 });
    const page = await exportSignedDelta(source, owner, { collection: COL, since_seq: 0, limit: 1 });
    assert.ok(page.entries[0].purge_proof, 'redacted receipt carries embedded purge proof');
    proofReplica.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=2000 WHERE owner_id=? AND key_id=?').run(OWNER, kp.key_id);
    await assert.rejects(applySignedDelta(proofReplica, owner, structuredClone(page)), error('SYNC_UNAUTHENTICATED_PURGE'));
    const tamperedProof = structuredClone(page);
    for (const key of tamperedProof.keys ?? []) if (key.key_id === kp.key_id) {
      Object.assign(key, { seq_revocation: 1, revocation_at_ms: 9999, threshold: { collection_id: COL, cutoff_seq: purgeAtt.seq, cutoff_hash: purgeAtt.chain_hash } });
    }
    await assert.rejects(applySignedDelta(proofReplica, owner, tamperedProof), error('SYNC_UNAUTHENTICATED_PURGE'));
    assert.equal(proofReplica.raw.prepare('SELECT COUNT(*) n FROM memory_purges').get().n, 0);
    assert.equal(proofReplica.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_key_revocations').get().n, 0);
  } finally { source.close(); proofReplica.close(); }
});

test('D2(a): bundle revocation can only restrict, applies lower thresholds, and is never persisted as local authority', async () => {
  await commit(db, put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(db, 'r1', 1000, kp);
  await commit(db, put('r2', 'fact-b', 'Fictional beta note.'));
  await sign(db, 'r2', 1100, kp);
  const delta = await exportSignedDelta(db, owner, { collection: COL });

  // T-R6: bundle threshold lower than the local sequence cutoff -> stricter conjunction wins.
  const replica = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await replica.prepare(sql).run();
    await registerOwnerKey(replica, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional lower threshold replica' }, 500);
    await applySignedDelta(replica, owner, delta);
    await revokeOwnerKey(replica, owner, { key_id: kp.key_id }, 9000);
    const lower = structuredClone(delta);
    lower.keys[0].seq_revocation = 1;
    lower.keys[0].threshold = { collection_id: COL, cutoff_seq: 1, cutoff_hash: db.raw.prepare('SELECT chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? AND seq=1').get(OWNER, COL).chain_hash };
    await assert.rejects(applySignedDelta(replica, owner, lower), error('KEY_REVOKED'));
    assert.equal(replica.raw.prepare('SELECT cutoff_seq FROM memory_attestation_revocation_thresholds WHERE owner_id=? AND key_id=? AND collection_id=?').get(OWNER, kp.key_id, COL).cutoff_seq, 2);
  } finally { replica.close(); }

  // T-R8: local key unrevoked + bundle declares a sequence revocation -> restriction enforced, not persisted.
  const fresh = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await fresh.prepare(sql).run();
    await registerOwnerKey(fresh, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional fresh replica' }, 500);
    const restricted = structuredClone(delta);
    restricted.keys[0].seq_revocation = 1;
    restricted.keys[0].threshold = { collection_id: COL, cutoff_seq: 1, cutoff_hash: db.raw.prepare('SELECT chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? AND seq=1').get(OWNER, COL).chain_hash };
    await assert.rejects(applySignedDelta(fresh, owner, restricted), error('KEY_REVOKED'));
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) n FROM memory_receipts').get().n, 0);
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_key_revocations').get().n, 0);
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_revocation_thresholds').get().n, 0);
    const applied = await applySignedDelta(fresh, owner, structuredClone(delta));
    assert.equal(applied.applied, 2, 'untampered history still applies because peer metadata was not made authoritative');
  } finally { fresh.close(); }

  // Unknown bundled key (explicit trustRegisteredKeysOnly:false): key identity may be imported, never peer revocation rows.
  const imported = await new LocalD1().init();
  try {
    for (const sql of RETENTION_SCHEMA) await imported.prepare(sql).run();
    const one = await exportSignedDelta(db, owner, { collection: COL, since_seq: 0, limit: 1 });
    one.keys[0].seq_revocation = 1;
    one.keys[0].revoked_at_ms = 5000;
    one.keys[0].threshold = { collection_id: COL, cutoff_seq: 1, cutoff_hash: db.raw.prepare('SELECT chain_hash FROM memory_chain_links WHERE owner_id=? AND collection_id=? AND seq=1').get(OWNER, COL).chain_hash };
    await applySignedDelta(imported, owner, one, { trustRegisteredKeysOnly: false });
    assert.equal(imported.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_key_revocations').get().n, 0);
    assert.equal(imported.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_revocation_thresholds').get().n, 0);
    assert.equal(imported.raw.prepare('SELECT revoked_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').get(OWNER, kp.key_id).revoked_at_ms, null);
  } finally { imported.close(); }
});

test('S3: a sequence-revoked key is refused in a collection created after its revocation', async () => {
  const lateCollection = 'late';
  await revokeOwnerKey(db, owner, { key_id: kp.key_id }, 5000); // owner principal knew shared/other, not late
  const lateWriter = { owner_id: OWNER, subject: 'late-writer', collections: [lateCollection], scopes: ['memory:read', 'memory:write'] };
  const lateOwner = { ...owner, collections: [COL, COL2, lateCollection] };
  const command = put('late-1', 'late.fact', 'Fictional late collection note.', 0, lateCollection);
  const p = await proposeFact(db, lateWriter, command);
  await approveProposal(db, lateOwner, { collection: lateCollection, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, lateWriter, { collection: lateCollection, proposal_id: p.proposal_id }, 'put');
  const receipt = db.raw.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?').get(OWNER, lateCollection, 'late-1');
  const chainHash = await computeChainHash({ owner_id: OWNER, collection_id: lateCollection, ...receipt }, GENESIS_HASH);
  const envelope = receiptEnvelope({ chain_hash: chainHash, prev_hash: GENESIS_HASH, seq: 1, key_id: kp.key_id, alg: ATTESTATION_ALG, signed_at_ms: 1000 },
    { ...receipt, owner_id: OWNER, collection_id: lateCollection });
  const signature = await signEnvelope(kp.private_jwk, envelope);
  db.raw.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(OWNER, lateCollection, 'late-1', 1, GENESIS_HASH, chainHash, kp.key_id, ATTESTATION_ALG, signature, 1000);
  const verdict = await verifyCollectionChain(db, OWNER, lateCollection);
  assert.equal(verdict.status, 'tampered');
  assert.ok(verdict.issues.some(issue => issue.code === 'KEY_REVOKED'));
  assert.equal((await verifyFactAttestation(db, OWNER, lateCollection, 'late.fact', 1)).reason, 'KEY_REVOKED');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_revocation_thresholds WHERE owner_id=? AND key_id=? AND collection_id=?')
    .get(OWNER, kp.key_id, lateCollection).n, 0);
});

test('the additive 0005 migration is idempotent and records legacy revoked keys explicitly without thresholds', async () => {
  const fresh = await new LocalD1().init();
  try {
    fresh.raw.exec('DROP TABLE memory_attestation_revocation_thresholds; DROP TABLE memory_attestation_key_revocations;');
    const key = await generateOwnerKeyPair();
    fresh.raw.prepare('INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?,?,?)')
      .run(OWNER, key.key_id, ATTESTATION_ALG, JSON.stringify(key.public_jwk), 'legacy', 100, 200);
    const sql = readFileSync(new URL('../../src/memory/migrations/0005_key_revocation.sql', import.meta.url), 'utf8');
    fresh.raw.exec(sql);
    fresh.raw.exec(sql);
    const tableNames = fresh.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'memory_attestation_%revocation%' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(tableNames, ['memory_attestation_key_revocations', 'memory_attestation_revocation_thresholds']);
    const marker = fresh.raw.prepare('SELECT * FROM memory_attestation_key_revocations WHERE owner_id=? AND key_id=?').get(OWNER, key.key_id);
    assert.deepEqual({ ...marker }, { owner_id: OWNER, key_id: key.key_id, revoked_at_ms: 200, seq_revocation: 0 });
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_revocation_thresholds').get().n, 0);
  } finally { fresh.close(); }
});

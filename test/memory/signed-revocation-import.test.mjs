/** G2 local opt-in signed revocation import: two fictional SQLite replicas, offline transport, native persistence. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import {
  evaluateSignedRevocationImport, applySignedRevocationImport
} from '../../local/signed-revocation-import.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import {
  ATTESTATION_ALG, GENESIS_HASH, generateOwnerKeyPair, publicKeyFingerprint, registerOwnerKey,
  revokeOwnerKey, attachReceiptAttestation, verifyCollectionChain, verifyFactAttestation
} from '../../src/memory/attestation.mjs';
import {
  SIGNED_REVOCATION_ALG, SIGNED_REVOCATION_KIND, SIGNED_REVOCATION_VERSION, signSignedRevocation
} from '../../src/memory/signed-revocation.mjs';
import { exportSignedDelta, applySignedDelta } from '../../src/memory/sync.mjs';

const OWNER = 'owner-demo', SHARED = 'shared', OTHER = 'other', THIRD = 'third';
const writer = { owner_id: OWNER, subject: 'client-write', collections: [SHARED, OTHER, THIRD],
  scopes: ['memory:read', 'memory:write'] };
const owner = { owner_id: OWNER, subject: 'owner-review', collections: [SHARED, OTHER, THIRD],
  scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export'] };

const put = (request_id, fact_id, content, collection) => ({ collection, request_id, fact_id, operation: 'put',
  expected_version: 0, content, source: 'fictional-signed-revocation-source',
  observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
const chainHash = (db, collection, seq) => {
  const row = db.raw.prepare('SELECT chain_hash FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND seq=?')
    .get(OWNER, collection, seq);
  assert.ok(row, `chain link ${collection}#${seq}`);
  return row.chain_hash;
};
async function commitFact(db, request_id, fact_id, content, collection = SHARED) {
  const p = await proposeFact(db, writer, put(request_id, fact_id, content, collection));
  await approveProposal(db, owner, { collection, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, writer, { collection, proposal_id: p.proposal_id }, 'put');
  return request_id;
}
async function signReceipt(db, request_id, key, signed_at_ms = 1000, collection = SHARED) {
  return await attachReceiptAttestation(db, { owner_id: OWNER, collection_id: collection, request_id,
    key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms });
}
async function register(db, key, label) {
  await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label }, 100);
}
function unsignedRevocation({ revoked, revokedFingerprint, signer, signerFingerprint, collection = SHARED,
  cutoff_seq, cutoff_hash, revoked_at_ms = 5000 }) {
  return { kind: SIGNED_REVOCATION_KIND, v: SIGNED_REVOCATION_VERSION, alg: SIGNED_REVOCATION_ALG,
    owner_id: OWNER, collection_id: collection, revoked_key_id: revoked.key_id,
    revoked_key_fingerprint: revokedFingerprint, cutoff_seq, cutoff_hash, revoked_at_ms,
    signer_key_id: signer.key_id, signer_key_fingerprint: signerFingerprint };
}
const allThresholds = async db => (await db.prepare(`SELECT owner_id,key_id,collection_id,cutoff_seq,cutoff_hash
  FROM memory_attestation_revocation_thresholds WHERE owner_id=? ORDER BY key_id,collection_id`).bind(OWNER).all()).results;
const count = async (db, table) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
const tempSetup = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'signed-revocation-import-'));
  const opened = [];
  t.after(async () => {
    for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
    await rm(dir, { recursive: true, force: true });
  });
  const open = async name => {
    const db = await openLocalDb(join(dir, name));
    opened.push(db);
    return db;
  };
  return { dir, open };
};

test('G2 local import: two SQLite replicas, offline declaration, native persistence, reopen, backdated sync denial, reduced grants and third collection intact', async t => {
  const { open } = await tempSetup(t);
  const source = await open('source.db');
  const targetPath = 'target.db';
  let target = await open(targetPath);
  const divergent = await open('divergent.db');
  const revokedKey = await generateOwnerKeyPair(), signerKey = await generateOwnerKeyPair();
  const revokedFp = await publicKeyFingerprint(revokedKey.public_jwk);
  const signerFp = await publicKeyFingerprint(signerKey.public_jwk);
  for (const db of [source, target, divergent]) {
    await register(db, revokedKey, 'fictional revoked key');
    await register(db, signerKey, 'fictional signer key');
  }

  // Source replica: two links signed by the old key, a local sequence revocation at cutoff 2, then a new link by the signer.
  await commitFact(source, 'r1', 'fact-1', 'Fictional alpha note.');
  await signReceipt(source, 'r1', revokedKey, 1000);
  await commitFact(source, 'r2', 'fact-2', 'Fictional beta note.');
  await signReceipt(source, 'r2', revokedKey, 1100);
  const tip2 = chainHash(source, SHARED, 2);
  const sourceRevocation = await revokeOwnerKey(source, owner, { key_id: revokedKey.key_id }, 5000);
  const sourceThreshold = sourceRevocation.thresholds.find(row => row.collection_id === SHARED);
  assert.deepEqual({ seq: sourceThreshold.cutoff_seq, hash: sourceThreshold.cutoff_hash },
    { seq: 2, hash: tip2 });
  await commitFact(source, 'r3', 'fact-3', 'Fictional gamma note.');
  await signReceipt(source, 'r3', signerKey, 6000);

  // Explicit offline transport: only the serialized signed declaration crosses between replicas.
  const signed = await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: signerKey, signerFingerprint: signerFp,
    cutoff_seq: 2, cutoff_hash: tip2, revoked_at_ms: 5000
  }), signerKey.private_jwk);
  const offlineDeclaration = JSON.parse(JSON.stringify(signed));

  // Target replica has two unrelated collections before its own local revocation.
  await commitFact(target, 'o1', 'other-fact', 'Fictional other collection note.', OTHER);
  await signReceipt(target, 'o1', revokedKey, 1500, OTHER);
  await commitFact(target, 't1', 'third-fact', 'Fictional third collection note.', THIRD);
  await signReceipt(target, 't1', revokedKey, 1600, THIRD);

  // Replicate the source shared prefix through the existing signed sync (no revocation persistence in sync).
  const sourceBundle = JSON.parse(JSON.stringify(await exportSignedDelta(source, owner, { collection: SHARED })));
  await applySignedDelta(target, owner, sourceBundle, { now: 8000 });
  assert.equal((await verifyCollectionChain(target, OWNER, SHARED)).status, 'verified');
  assert.equal((await verifyCollectionChain(target, OWNER, OTHER)).status, 'verified');
  assert.equal((await verifyCollectionChain(target, OWNER, THIRD)).status, 'verified');

  // Target revoked the same key later at its own shared tip 3; other and third snapshots are at tip 1.
  const targetRevocation = await revokeOwnerKey(target, owner, { key_id: revokedKey.key_id }, 9000);
  const sharedBefore = targetRevocation.thresholds.find(row => row.collection_id === SHARED);
  assert.equal(sharedBefore.cutoff_seq, 3);
  assert.equal(sharedBefore.cutoff_hash, chainHash(target, SHARED, 3));
  const thresholdsBefore = await allThresholds(target);
  const rowFor = (rows, collection) => rows.find(row => row.key_id === revokedKey.key_id && row.collection_id === collection);
  const sharedRowBefore = rowFor(thresholdsBefore, SHARED);
  const otherRowBefore = rowFor(thresholdsBefore, OTHER);
  const thirdRowBefore = rowFor(thresholdsBefore, THIRD);
  const keyRowBefore = target.raw.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?')
    .get(OWNER, revokedKey.key_id);
  const revocationsBefore = target.raw.prepare('SELECT * FROM memory_attestation_key_revocations WHERE owner_id=? ORDER BY key_id').all();
  const trustProvider = async () => ({ anchors: [signerFp], authorized_revokers: [signerFp] });
  const now = 10000;
  const thresholdJson = async db => JSON.stringify(await allThresholds(db));

  // Trust is injected by the local provider contract only: missing or empty trust never promotes a peer declaration.
  await assert.rejects(evaluateSignedRevocationImport(target, owner, offlineDeclaration, { now }),
    { code: 'SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED' });
  const unlisted = await evaluateSignedRevocationImport(target, owner, offlineDeclaration,
    { now, trustProvider: async () => ({ anchors: [], authorized_revokers: [] }) });
  assert.equal(unlisted.ok, false);
  assert.equal(unlisted.status, 'rejected');
  assert.equal(unlisted.reason_code, 'SIGNED_REVOCATION_SIGNER_NOT_ANCHORED');
  const unauthorizedSigner = await evaluateSignedRevocationImport(target, owner, offlineDeclaration,
    { now, trustProvider: async () => ({ anchors: [signerFp], authorized_revokers: [] }) });
  assert.equal(unauthorizedSigner.reason_code, 'SIGNED_REVOCATION_SIGNER_NOT_AUTHORIZED');

  // Reduced grants: approve is required on the exact collection; read/write grants cannot import revocations.
  const reducedOwner = { owner_id: OWNER, subject: 'owner-reduced', grants: {
    [SHARED]: ['memory:approve'], [OTHER]: ['memory:read'], [THIRD]: ['memory:read']
  } };
  await assert.rejects(applySignedRevocationImport(target, reducedOwner,
    { ...offlineDeclaration, collection_id: OTHER }, { now, trustProvider }), { code: 'FORBIDDEN' });
  await assert.rejects(applySignedRevocationImport(target,
    { owner_id: OWNER, subject: 'owner-read-only', grants: { [SHARED]: ['memory:read'] } },
    offlineDeclaration, { now, trustProvider }), { code: 'FORBIDDEN' });
  await assert.rejects(applySignedRevocationImport(target, writer, offlineDeclaration, { now, trustProvider }),
    { code: 'FORBIDDEN' });
  assert.equal(await thresholdJson(target), JSON.stringify(thresholdsBefore));

  // Self-revocation is verification-only restriction metadata and is never promoted into native state.
  const selfSigned = await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: revokedKey, signerFingerprint: revokedFp,
    cutoff_seq: 1, cutoff_hash: chainHash(target, SHARED, 1), revoked_at_ms: 5000
  }), revokedKey.private_jwk);
  const selfEvaluation = await evaluateSignedRevocationImport(target, owner, selfSigned, { now, trustProvider });
  assert.equal(selfEvaluation.ok, false);
  assert.equal(selfEvaluation.verified, true);
  assert.equal(selfEvaluation.status, 'refused');
  assert.equal(selfEvaluation.reason_code, 'SIGNED_REVOCATION_SELF_NOT_PERSISTABLE');
  assert.equal(selfEvaluation.verification.status, 'restriction_only');
  assert.equal(selfEvaluation.verification.authoritative, false);
  const selfApplied = await applySignedRevocationImport(target, owner, selfSigned, { now, trustProvider });
  assert.equal(selfApplied.applied, false);
  assert.equal(selfApplied.persisted, false);
  assert.equal(await thresholdJson(target), JSON.stringify(thresholdsBefore));

  // Decision is read-only and reports the stricter declaration cutoff that would be persisted.
  const evaluated = await evaluateSignedRevocationImport(target, owner, offlineDeclaration, { now, trustProvider });
  assert.equal(evaluated.ok, true);
  assert.equal(evaluated.verified, true);
  assert.equal(evaluated.status, 'accepted');
  assert.equal(evaluated.decision_only, true);
  assert.equal(evaluated.would_update, true);
  assert.equal(evaluated.applied, false);
  assert.equal(evaluated.persisted, false);
  assert.equal(evaluated.action, 'update_threshold');
  assert.deepEqual({ seq: evaluated.effective.cutoff_seq, hash: evaluated.effective.cutoff_hash,
    source: evaluated.effective.cutoff_source }, { seq: 2, hash: tip2, source: 'declaration' });
  assert.equal(await thresholdJson(target), JSON.stringify(thresholdsBefore));

  // If the injected trust provider changes across the await, persistence rechecks and writes nothing.
  let providerCalls = 0;
  const changingProvider = async () => (++providerCalls === 1
    ? { anchors: [signerFp], authorized_revokers: [signerFp] }
    : { anchors: [], authorized_revokers: [] });
  await assert.rejects(applySignedRevocationImport(target, owner, offlineDeclaration,
    { now, trustProvider: changingProvider }), { code: 'SIGNED_REVOCATION_STATE_CHANGED' });
  assert.equal(await thresholdJson(target), JSON.stringify(thresholdsBefore));

  // Apply persists only the shared threshold, monotonically tightening 3 -> 2.
  const applied = await applySignedRevocationImport(target, owner, offlineDeclaration, { now, trustProvider });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, 'accepted');
  assert.equal(applied.decision_only, false);
  assert.equal(applied.applied, true);
  assert.equal(applied.persisted, true);
  assert.equal(applied.would_update, true);
  assert.equal(applied.action, 'update_threshold');
  assert.deepEqual({ seq: applied.effective.cutoff_seq, hash: applied.effective.cutoff_hash },
    { seq: 2, hash: tip2 });
  const thresholdsAfter = await allThresholds(target);
  const sharedRowAfter = rowFor(thresholdsAfter, SHARED);
  assert.deepEqual({ ...sharedRowAfter }, { owner_id: OWNER, key_id: revokedKey.key_id, collection_id: SHARED,
    cutoff_seq: 2, cutoff_hash: tip2 });
  assert.deepEqual(rowFor(thresholdsAfter, OTHER), otherRowBefore, 'other collection threshold unchanged');
  assert.deepEqual(rowFor(thresholdsAfter, THIRD), thirdRowBefore, 'third collection threshold unchanged');
  assert.deepEqual(target.raw.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?')
    .get(OWNER, revokedKey.key_id), keyRowBefore, 'key rows untouched');
  assert.deepEqual(target.raw.prepare('SELECT * FROM memory_attestation_key_revocations WHERE owner_id=? ORDER BY key_id').all(),
    revocationsBefore, 'revocation marker untouched');
  for (const collection of [SHARED, OTHER, THIRD]) {
    assert.equal((await verifyCollectionChain(target, OWNER, collection)).status, 'verified', collection);
  }
  assert.equal((await verifyFactAttestation(target, OWNER, SHARED, 'fact-1', 1)).status, 'verified');
  assert.equal((await verifyFactAttestation(target, OWNER, OTHER, 'other-fact', 1)).status, 'verified');
  assert.equal((await verifyFactAttestation(target, OWNER, THIRD, 'third-fact', 1)).status, 'verified');

  // Identical replay is idempotent and writes nothing.
  const replay = await applySignedRevocationImport(target, owner, offlineDeclaration, { now, trustProvider });
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, false);
  assert.equal(replay.persisted, false);
  assert.equal(replay.would_update, false);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.action, 'none');
  assert.deepEqual(rowFor(await allThresholds(target), SHARED), sharedRowAfter);

  // Reopen the SQLite file: the native threshold is still enforced and replay remains idempotent.
  target.close();
  target = await open(targetPath);
  const reopenedThresholds = await allThresholds(target);
  assert.deepEqual(rowFor(reopenedThresholds, SHARED), sharedRowAfter);
  assert.deepEqual(rowFor(reopenedThresholds, OTHER), otherRowBefore);
  assert.deepEqual(rowFor(reopenedThresholds, THIRD), thirdRowBefore);
  assert.equal((await verifyCollectionChain(target, OWNER, SHARED)).status, 'verified');
  const replayReopened = await evaluateSignedRevocationImport(target, owner, offlineDeclaration, { now, trustProvider });
  assert.equal(replayReopened.ok, true);
  assert.equal(replayReopened.idempotent, true);
  assert.equal(replayReopened.would_update, false);

  // A divergent replica that does not know the revocation signs a new link with the old key using a backdated timestamp.
  // Existing sync rejects it via the locally adopted native threshold before writing anything.
  await applySignedDelta(divergent, owner,
    JSON.parse(JSON.stringify(await exportSignedDelta(source, owner, { collection: SHARED }))), { now: 8000 });
  assert.equal((await verifyCollectionChain(divergent, OWNER, SHARED)).status, 'verified');
  await commitFact(divergent, 'r4', 'fact-4', 'Fictional divergent note.');
  const backdated = await signReceipt(divergent, 'r4', revokedKey, 1000);
  assert.equal(backdated.signed_at_ms, 1000);
  const backdatedBundle = JSON.parse(JSON.stringify(await exportSignedDelta(divergent, owner,
    { collection: SHARED, since_seq: 3 })));
  assert.equal(backdatedBundle.entries.length, 1);
  assert.equal(backdatedBundle.entries[0].attestation.key_id, revokedKey.key_id);
  await assert.rejects(applySignedDelta(target, owner, backdatedBundle, { now: 10000 }), { code: 'KEY_REVOKED' });
  assert.equal(target.raw.prepare('SELECT COUNT(*) AS n FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
    .get(OWNER, SHARED, 'r4').n, 0);
  assert.equal(await thresholdJson(target), JSON.stringify(reopenedThresholds));
  assert.equal((await verifyCollectionChain(target, OWNER, SHARED)).status, 'verified');

  // Conflicts and unreconciled cutoffs never write.
  const conflictSigned = await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: signerKey, signerFingerprint: signerFp,
    cutoff_seq: 2, cutoff_hash: 'f'.repeat(64), revoked_at_ms: 5000
  }), signerKey.private_jwk);
  const conflictEvaluation = await evaluateSignedRevocationImport(target, owner, conflictSigned, { now, trustProvider });
  assert.equal(conflictEvaluation.ok, false);
  assert.equal(conflictEvaluation.status, 'conflict');
  assert.equal(conflictEvaluation.reason_code, 'SIGNED_REVOCATION_CUTOFF_CONFLICT');
  assert.equal(conflictEvaluation.effective, null);
  const conflictApplied = await applySignedRevocationImport(target, owner, conflictSigned, { now, trustProvider });
  assert.equal(conflictApplied.ok, false);
  assert.equal(conflictApplied.applied, false);
  assert.equal(conflictApplied.persisted, false);
  assert.deepEqual(rowFor(await allThresholds(target), SHARED), sharedRowAfter);

  const unreconciledSigned = await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: signerKey, signerFingerprint: signerFp,
    cutoff_seq: 99, cutoff_hash: 'e'.repeat(64), revoked_at_ms: 5000
  }), signerKey.private_jwk);
  const unreconciledEvaluation = await evaluateSignedRevocationImport(target, owner, unreconciledSigned, { now, trustProvider });
  assert.equal(unreconciledEvaluation.ok, false);
  assert.equal(unreconciledEvaluation.status, 'unreconciled');
  assert.equal(unreconciledEvaluation.reason_code, 'SIGNED_REVOCATION_CUTOFF_UNVERIFIABLE');
  assert.equal(unreconciledEvaluation.effective, null);
  const unreconciledApplied = await applySignedRevocationImport(target, owner, unreconciledSigned, { now, trustProvider });
  assert.equal(unreconciledApplied.ok, false);
  assert.equal(unreconciledApplied.applied, false);
  assert.equal(unreconciledApplied.persisted, false);
  assert.deepEqual(rowFor(await allThresholds(target), SHARED), sharedRowAfter);
});

test('G2 local import refuses unrepresentable local states, malformed provider contracts and missing collections without writes', async t => {
  const { open } = await tempSetup(t);
  const db = await open('unrepresentable.db');
  const revokedKey = await generateOwnerKeyPair(), signerKey = await generateOwnerKeyPair();
  const revokedFp = await publicKeyFingerprint(revokedKey.public_jwk);
  const signerFp = await publicKeyFingerprint(signerKey.public_jwk);
  await register(db, revokedKey, 'fictional revoked key');
  await register(db, signerKey, 'fictional signer key');
  await commitFact(db, 'r1', 'fact-1', 'Fictional alpha note.');
  await signReceipt(db, 'r1', revokedKey, 1000);
  const tip1 = chainHash(db, SHARED, 1);
  const declaration = JSON.parse(JSON.stringify(await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: signerKey, signerFingerprint: signerFp,
    cutoff_seq: 1, cutoff_hash: tip1, revoked_at_ms: 5000
  }), signerKey.private_jwk)));
  const trustProvider = async context => {
    assert.deepEqual(Object.keys(context).sort(), ['collection_id', 'now', 'owner_id']);
    return { anchors: [signerFp], authorized_revokers: [signerFp] };
  };
  const now = 10000;

  // A key not locally sequence-revoked cannot gain a per-collection native revocation from a peer declaration.
  const unrevokedEvaluation = await evaluateSignedRevocationImport(db, owner, declaration, { now, trustProvider });
  assert.equal(unrevokedEvaluation.ok, false);
  assert.equal(unrevokedEvaluation.verified, true);
  assert.equal(unrevokedEvaluation.status, 'refused');
  assert.equal(unrevokedEvaluation.reason_code, 'SIGNED_REVOCATION_PER_COLLECTION_UNREPRESENTABLE');
  assert.equal(unrevokedEvaluation.would_update, false);
  const unrevokedApplied = await applySignedRevocationImport(db, owner, declaration, { now, trustProvider });
  assert.equal(unrevokedApplied.ok, false);
  assert.equal(unrevokedApplied.applied, false);
  assert.equal(unrevokedApplied.persisted, false);
  assert.equal(await count(db, 'memory_attestation_key_revocations'), 0);
  assert.equal(await count(db, 'memory_attestation_revocation_thresholds'), 0);
  assert.equal((await verifyCollectionChain(db, OWNER, SHARED)).status, 'verified');

  // Trust provider is required, strict and fail-closed; a declaration cannot supply flags for it.
  await assert.rejects(evaluateSignedRevocationImport(db, owner, declaration, { now }),
    { code: 'SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED' });
  await assert.rejects(evaluateSignedRevocationImport(db, owner, declaration,
    { now, trustProvider: async () => ({ anchors: [signerFp], authorized_revokers: [signerFp], trusted: true }) }),
    { code: 'SIGNED_REVOCATION_TRUST_PROVIDER_FAILED' });
  await assert.rejects(evaluateSignedRevocationImport(db, owner, declaration,
    { now, trustProvider: async () => ({ anchors: ['not-hex'], authorized_revokers: [signerFp] }) }),
    { code: 'SIGNED_REVOCATION_TRUST_PROVIDER_FAILED' });
  await assert.rejects(evaluateSignedRevocationImport(db, owner, declaration,
    { now, trustProvider: async () => { throw new Error('fictional provider failure'); } }),
    { code: 'SIGNED_REVOCATION_TRUST_PROVIDER_FAILED' });
  const methodEvaluation = await evaluateSignedRevocationImport(db, owner, declaration,
    { now, trustProvider: { async getTrustedRevocationState() { return { anchors: [signerFp], authorized_revokers: [signerFp] }; } } });
  assert.equal(methodEvaluation.ok, false);
  assert.equal(methodEvaluation.status, 'refused');

  // Legacy time revocations stay legacy time; no sequence threshold is invented or overwritten.
  db.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=2000 WHERE owner_id=? AND key_id=?')
    .run(OWNER, revokedKey.key_id);
  const legacyApplied = await applySignedRevocationImport(db, owner, declaration, { now, trustProvider });
  assert.equal(legacyApplied.ok, false);
  assert.equal(legacyApplied.status, 'refused');
  assert.equal(legacyApplied.reason_code, 'SIGNED_REVOCATION_LEGACY_TIME_UNREPRESENTABLE');
  assert.equal(legacyApplied.applied, false);
  assert.equal(await count(db, 'memory_attestation_revocation_thresholds'), 0);
  assert.equal((await verifyCollectionChain(db, OWNER, SHARED)).status, 'verified');

  // A locally sequence-revoked key without a threshold for the verified collection stays unusable: no remote cutoff is adopted.
  const otherDb = await open('missing-threshold.db');
  await register(otherDb, revokedKey, 'fictional revoked key');
  await register(otherDb, signerKey, 'fictional signer key');
  const subsetOwner = { owner_id: OWNER, subject: 'owner-subset', scopes: ['memory:approve'], collections: [OTHER] };
  const revoked = await revokeOwnerKey(otherDb, subsetOwner, { key_id: revokedKey.key_id }, 5000);
  assert.deepEqual(revoked.thresholds.map(row => row.collection_id), [OTHER]);
  const genesisDeclaration = await signSignedRevocation(unsignedRevocation({
    revoked: revokedKey, revokedFingerprint: revokedFp, signer: signerKey, signerFingerprint: signerFp,
    cutoff_seq: 0, cutoff_hash: GENESIS_HASH, revoked_at_ms: 5000
  }), signerKey.private_jwk);
  const missingEvaluation = await evaluateSignedRevocationImport(otherDb, owner, genesisDeclaration, { now, trustProvider });
  assert.equal(missingEvaluation.ok, false);
  assert.equal(missingEvaluation.status, 'rejected');
  assert.equal(missingEvaluation.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  assert.equal(missingEvaluation.effective, null);
  const missingApplied = await applySignedRevocationImport(otherDb, owner, genesisDeclaration, { now, trustProvider });
  assert.equal(missingApplied.ok, false);
  assert.equal(missingApplied.applied, false);
  assert.equal(missingApplied.persisted, false);
  assert.equal(otherDb.raw.prepare(`SELECT COUNT(*) AS n FROM memory_attestation_revocation_thresholds
    WHERE owner_id=? AND key_id=? AND collection_id=?`).get(OWNER, revokedKey.key_id, SHARED).n, 0);
  assert.equal((await allThresholds(otherDb)).length, 1);

  // Malformed options/database are explicit failures.
  await assert.rejects(evaluateSignedRevocationImport(db, owner, declaration, { now, trustProvider, extra: true }),
    { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(applySignedRevocationImport({}, owner, declaration, { now, trustProvider }),
    { code: 'SIGNED_REVOCATION_UNSUPPORTED_DATABASE' });
});

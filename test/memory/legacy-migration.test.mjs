/** N5: explicit offline legacy provenance verification and owner-approved migration; no silent upgrade/fallback. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { proposeFact, approveProposal, commitProposal, hash, MemoryError } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import {
  generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, attachPurgeAttestation, signChainHash,
  verifyCollectionChain, publicKeyFingerprint, verifyEnvelope, receiptEnvelope, revokeOwnerKey
} from '../../src/memory/attestation.mjs';
import { exportVerifiableCollection, canonicalVerifiable } from '../../src/memory/recovery/verifiable.mjs';
import { canonicalExport } from '../../src/memory/recovery/archive.mjs';
import { verifyLegacyArchiveProvenance, previewLegacyMigration as previewRaw, migrateLegacyArchive as migrateRaw, canonicalLegacyRevocationManifest, LEGACY_REVOCATION_MANIFEST_FORMAT, LEGACY_MIGRATION_FORMAT, LEGACY_MIGRATION_REVIEW_FORMAT, LEGACY_PROVENANCE } from '../../src/memory/recovery/legacy-migration.mjs';
const previewLegacyMigration = (principal, archive, options) => previewRaw(principal, archive, {allowUnverifiedRevocations:true,...options});
const migrateLegacyArchive = (db, principal, options) => migrateRaw(db, principal, {allowUnverifiedRevocations:true,...options});

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const OWNER = 'owner-demo', COL = 'shared';
const error = code => e => e instanceof MemoryError && e.code === code;
const writer = { owner_id: OWNER, subject: 'client-write', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const reviewer = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export', 'memory:restore'] };
const migrationPrincipal = { owner_id: OWNER, subject: 'owner-offline-migration', collections: [COL], scopes: ['memory:read', 'memory:write', 'memory:approve', 'memory:export', 'memory:purge'] };
const restorePrincipal = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:restore'] };

let dir;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'legacy-migration-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function writeFact(db, request_id, fact_id, content, expected_version = 0) {
  const p = await proposeFact(db, writer, { collection: COL, request_id, fact_id, operation: 'put', expected_version, content, source: 'fictional-legacy', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  return commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put');
}
const compactEnvelope = att => JSON.stringify({ v: 2, kind: 'receipt', chain_hash: att.chain_hash, seq: att.seq, key_id: att.key_id, alg: att.alg, signed_at_ms: att.signed_at_ms });

async function legacySourceArchive({ withArchivedRevocation = false } = {}) {
  const db = await openLocalDb(':memory:');
  const kp = await generateOwnerKeyPair();
  let signedAt = 100;
  await registerOwnerKey(db, reviewer, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional legacy key' }, 50);
  const sign = async request_id => attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  // current-v2 receipt -> later overwritten with legacy hash-only signature
  await writeFact(db, 'legacy-1', 'fact.alpha', 'Fictional alpha legacy content.'); await sign('legacy-1');
  // current-v2 receipt -> later overwritten with legacy compact-v2 envelope signature
  await writeFact(db, 'legacy-2', 'fact.beta', 'Fictional beta legacy content.'); await sign('legacy-2');
  // unsigned 0.8-style receipt (no attestation)
  await writeFact(db, 'unsigned-3', 'fact.gamma', 'Fictional gamma unsigned content.');
  // current v2 + signed purge (content absent; preserved only in source)
  await writeFact(db, 'purge-4', 'fact.gone', 'FICTIONAL_GONE_TEXT'); await sign('purge-4');
  await purgeFact(db, reviewer, { collection: COL, fact_id: 'fact.gone' }, 500);
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact.gone', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  if (withArchivedRevocation) await revokeOwnerKey(db, reviewer, { key_id: kp.key_id }, 750);
  const archive = await exportVerifiableCollection(db, reviewer, { collection: COL }, 1000);
  db.close();
  for (const att of archive.receipt_attestations) {
    if (att.request_id === 'legacy-1') att.signature_b64 = await signChainHash(kp.private_jwk, att.chain_hash);
    if (att.request_id === 'legacy-2') {
      const digest = await hash(compactEnvelope(att));
      att.signature_b64 = await signChainHash(kp.private_jwk, digest);
    }
  }
  archive.sha256 = await hash(canonicalVerifiable(archive));
  const fingerprint = await publicKeyFingerprint(kp.public_jwk);
  return { archive, trustedKey: { key_id: kp.key_id, public_jwk: kp.public_jwk }, fingerprint, kp };
}

async function substituteUnsignedContent(archive) {
  const copy = structuredClone(archive);
  const fact = copy.facts.find(f => f.id === 'fact.gamma');
  const payload = fact.versions[0].payload;
  payload.content = 'Fictional gamma content substituted after review.';
  const receipt = copy.receipts.find(r => r.request_id === payload.request_id);
  receipt.digest = await hash(JSON.stringify({ owner_id: OWNER, ...payload }));
  copy.canonical_sha256 = await hash(canonicalExport({ owner_id: OWNER, collection: COL, facts: copy.facts, purged: copy.purged }));
  copy.sha256 = await hash(canonicalVerifiable(copy));
  return copy;
}

async function freshTarget() {
  const db = await openLocalDb(':memory:');
  const kp = await generateOwnerKeyPair();
  await registerOwnerKey(db, reviewer, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional migrated target key' }, 50);
  const signer = { key_id: kp.key_id, sign: chainHash => signChainHash(kp.private_jwk, chainHash) };
  return { db, kp, signer };
}

async function tableCounts(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results.map(r => r.name);
  const counts = {};
  for (const name of tables) counts[name] = (await db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).first()).n;
  return counts;
}

test('N5: provenance distinguishes legacy hash-only, compact v2, current v2 and unsigned; legacy signatures do not verify as current fallback', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive();
  const verification = await verifyLegacyArchiveProvenance(restorePrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  assert.equal(verification.summary.legacy_hash_only, 1);
  assert.equal(verification.summary.legacy_v2_compact, 1);
  assert.equal(verification.summary.current_v2 >= 2, true); // purge receipt + purge event (and current receipt)
  assert.equal(verification.summary.unsigned_receipts, 1);
  assert.equal(verification.provenance_by_request.get('legacy-1').provenance, LEGACY_PROVENANCE.HASH_ONLY);
  assert.equal(verification.provenance_by_request.get('legacy-2').provenance, LEGACY_PROVENANCE.COMPACT_V2);
  assert.deepEqual(verification.unsigned_receipts.map(r => r.request_id), ['unsigned-3']);
  // The legacy signatures remain incompatible with the strict current verifier (no fallback).
  const legacyAtt = archive.receipt_attestations.find(a => a.request_id === 'legacy-1');
  const legacyReceipt = archive.receipts.find(r => r.request_id === 'legacy-1');
  assert.equal(await verifyEnvelope(trustedKey.public_jwk, receiptEnvelope({ ...legacyAtt, owner_id: OWNER, collection_id: COL }, { ...legacyReceipt, owner_id: OWNER, collection_id: COL }), legacyAtt.signature_b64), false);
});

test('N5: verification negatives: wrong fingerprint, tampered legacy signature, tampered receipt, altered trusted key', async () => {
  const { archive, trustedKey, fingerprint, kp } = await legacySourceArchive();
  await assert.rejects(verifyLegacyArchiveProvenance(restorePrincipal, archive, { trustedKey, expectedFingerprint: '0'.repeat(64) }), error('TRUSTED_KEY_FINGERPRINT_MISMATCH'));
  const changedSig = structuredClone(archive);
  const att = changedSig.receipt_attestations.find(a => a.request_id === 'legacy-1');
  att.signature_b64 = att.signature_b64.slice(0, -4) + (att.signature_b64.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  changedSig.sha256 = await hash(canonicalVerifiable(changedSig));
  await assert.rejects(verifyLegacyArchiveProvenance(restorePrincipal, changedSig, { trustedKey, expectedFingerprint: fingerprint }), error => ['LEGACY_SIGNATURE_INVALID', 'INVALID_LEGACY_ARCHIVE'].includes(error.code));
  const changedReceipt = structuredClone(archive);
  changedReceipt.receipts.find(r => r.request_id === 'legacy-1').actor = 'altered-actor';
  changedReceipt.sha256 = await hash(canonicalVerifiable(changedReceipt));
  await assert.rejects(verifyLegacyArchiveProvenance(restorePrincipal, changedReceipt, { trustedKey, expectedFingerprint: fingerprint }), error('INVALID_LEGACY_ARCHIVE'));
  const other = await generateOwnerKeyPair();
  const otherFp = await publicKeyFingerprint(other.public_jwk);
  await assert.rejects(verifyLegacyArchiveProvenance(restorePrincipal, archive, { trustedKey: { key_id: other.key_id, public_jwk: other.public_jwk }, expectedFingerprint: otherFp }), error('TRUSTED_KEY_NOT_IN_ARCHIVE'));
  // Archive public key that disagrees with the externally trusted key under the same id is refused.
  const fakeKey = { ...archive, keys: archive.keys.map(k => ({ ...k, public_jwk: other.public_jwk })) };
  fakeKey.sha256 = await hash(canonicalVerifiable(fakeKey));
  await assert.rejects(verifyLegacyArchiveProvenance(restorePrincipal, fakeKey, { trustedKey, expectedFingerprint: fingerprint }), error('TRUSTED_KEY_MISMATCH'));
});

test('N5: explicit preview shows exact contents/provenance/review_digest; migration requires matching review digest and refuses archive substitution', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive();
  const originalText = JSON.stringify(archive);
  const legacySignatures = archive.receipt_attestations.map(a => [a.request_id, a.signature_b64]);
  const preview = await previewLegacyMigration(migrationPrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  assert.equal(preview.format, LEGACY_MIGRATION_REVIEW_FORMAT);
  assert.match(preview.review_digest, /^[0-9a-f]{64}$/);
  assert.equal(preview.owner_id, OWNER);
  assert.equal(preview.collection, COL);
  assert.equal(preview.source.canonical_sha256, archive.canonical_sha256);
  assert.equal(preview.source.archive_sha256, archive.sha256);
  assert.equal(preview.trusted_key.fingerprint, fingerprint);
  const entries = Object.fromEntries(preview.entries.map(e => [e.request_id, e]));
  assert.equal(entries['legacy-1'].content, 'Fictional alpha legacy content.');
  assert.equal(entries['legacy-1'].old_provenance, LEGACY_PROVENANCE.HASH_ONLY);
  assert.equal(entries['legacy-2'].content, 'Fictional beta legacy content.');
  assert.equal(entries['legacy-2'].old_provenance, LEGACY_PROVENANCE.COMPACT_V2);
  assert.equal(entries['unsigned-3'].content, 'Fictional gamma unsigned content.');
  assert.equal(entries['unsigned-3'].old_provenance, LEGACY_PROVENANCE.UNSIGNED);
  assert.equal(entries['unsigned-3'].old_verified, false);
  assert.match(entries['unsigned-3'].proposal_digest, /^[0-9a-f]{64}$/);
  assert.ok(preview.entries.every(e => e.requires_new_owner_approval === true && e.command && e.proposal_digest));

  const { db, kp: targetKp, signer } = await freshTarget();
  try {
    // Boolean approval alone is no longer accepted by the API.
    await assert.rejects(migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, approve: true }), error('OWNER_APPROVAL_REQUIRED'));
    await assert.rejects(migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: 'f'.repeat(64), approve: true }), error('REVIEW_DIGEST_MISMATCH'));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0);

    // Replacing unsigned content after review and recomputing archive digests changes review_digest; old approval is refused.
    const substituted = await substituteUnsignedContent(archive);
    const substitutedPreview = await previewLegacyMigration(migrationPrincipal, substituted, { trustedKey, expectedFingerprint: fingerprint });
    assert.notEqual(substitutedPreview.review_digest, preview.review_digest);
    assert.equal(substitutedPreview.entries.find(e => e.request_id === 'unsigned-3').content, 'Fictional gamma content substituted after review.');
    await assert.rejects(migrateLegacyArchive(db, migrationPrincipal, { archive: substituted, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest }), error('REVIEW_DIGEST_MISMATCH'));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0);

    const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 });
    assert.equal(manifest.format, LEGACY_MIGRATION_FORMAT);
    assert.equal(manifest.review.review_digest, preview.review_digest);
    assert.equal(manifest.owner_approval.approved, true);
    assert.equal(manifest.owner_approval.approvals, 3); // alpha, beta, gamma(original unsigned)
    assert.equal(manifest.owner_approval.review_digest, preview.review_digest);
    assert.equal(manifest.trusted_key.fingerprint, fingerprint);
    const byRequest = Object.fromEntries(manifest.coverage.map(c => [c.request_id, c]));
    assert.equal(byRequest['legacy-1'].old_provenance, LEGACY_PROVENANCE.HASH_ONLY);
    assert.equal(byRequest['legacy-2'].old_provenance, LEGACY_PROVENANCE.COMPACT_V2);
    assert.equal(byRequest['unsigned-3'].old_provenance, LEGACY_PROVENANCE.UNSIGNED);
    assert.equal(byRequest['unsigned-3'].old_verified, false);
    assert.ok(manifest.coverage.every(c => c.new_owner_approval === true && c.new_provenance === LEGACY_PROVENANCE.CURRENT_V2));
    assert.deepEqual(manifest.purged_preserved.map(p => p.fact_id), ['fact.gone']);
    assert.equal(JSON.stringify(manifest).includes('FICTIONAL_GONE_TEXT'), false);
    const chain = await verifyCollectionChain(db, OWNER, COL);
    assert.equal(chain.status, 'verified');
    assert.equal(chain.verified_count, 3);
    assert.equal(chain.tip_seq, 3);
    assert.equal(manifest.target.new_chain.tip_hash, chain.tip_hash);
    const atts = (await db.prepare('SELECT request_id,key_id,signature_b64 FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=?').bind(OWNER, COL).all()).results;
    assert.ok(atts.every(a => a.key_id === targetKp.key_id));
    // Original archive evidence is preserved untouched by migration; legacy signatures stay legacy.
    assert.equal(JSON.stringify(archive), originalText);
    assert.deepEqual(archive.receipt_attestations.map(a => [a.request_id, a.signature_b64]), legacySignatures);
    // Re-running into an occupied target is refused (even with the correct review digest).
    await assert.rejects(migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest }), error('COLLECTION_NOT_EMPTY'));
  } finally { db.close(); }
});

test('N5: 0.8 unsigned archive (no keys, no attestations) migrates only through new owner approval and fresh v2 signatures', async () => {
  const source = await openLocalDb(':memory:');
  await writeFact(source, 'u-1', 'fact.old1', 'Fictional 0.8 fact one.');
  await writeFact(source, 'u-2', 'fact.old2', 'Fictional 0.8 fact two.');
  const archive = await exportVerifiableCollection(source, reviewer, { collection: COL }, 1000);
  source.close();
  assert.deepEqual(archive.keys, []);
  assert.deepEqual(archive.receipt_attestations, []);
  assert.equal(archive.receipts.length, 2);
  const external = await generateOwnerKeyPair();
  const fingerprint = await publicKeyFingerprint(external.public_jwk);
  const trustedKey = { key_id: external.key_id, public_jwk: external.public_jwk };
  const verification = await verifyLegacyArchiveProvenance(restorePrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  assert.equal(verification.summary.unsigned_receipts, 2);
  assert.equal(verification.summary.legacy_hash_only, 0);
  const preview = await previewLegacyMigration(migrationPrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  assert.equal(preview.entries.length, 2);
  assert.deepEqual(preview.entries.map(e => e.content), ['Fictional 0.8 fact one.', 'Fictional 0.8 fact two.']);
  assert.ok(preview.entries.every(e => e.old_provenance === LEGACY_PROVENANCE.UNSIGNED && e.old_verified === false && e.requires_new_owner_approval === true));
  const { db, kp: targetKp, signer } = await freshTarget();
  try {
    const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 });
    assert.equal(manifest.review.review_digest, preview.review_digest);
    assert.equal(manifest.coverage.length, 2);
    assert.ok(manifest.coverage.every(c => c.old_provenance === LEGACY_PROVENANCE.UNSIGNED && c.old_verified === false && c.new_owner_approval === true));
    const chain = await verifyCollectionChain(db, OWNER, COL);
    assert.equal(chain.status, 'verified');
    assert.equal(chain.verified_count, 2);
    assert.equal(archive.receipt_attestations.length, 0); // source evidence not silently upgraded
    assert.ok((await db.prepare('SELECT key_id FROM memory_receipt_attestations').all()).results.every(r => r.key_id === targetKp.key_id));
  } finally { db.close(); }
});

test('N5: migration is atomic: signer failure at first, second and last signature rolls back every table and allows retry', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive();
  const preview = await previewLegacyMigration(migrationPrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  const versions = archive.facts.reduce((n, f) => n + f.versions.length, 0);
  assert.equal(versions, 3);
  for (const failAt of [1, 2, versions]) {
    const { db, signer } = await freshTarget();
    try {
      const before = await tableCounts(db);
      const boom = new Error(`boom at signature ${failAt}`);
      let calls = 0;
      const flaky = {
        key_id: signer.key_id,
        sign: async chainHash => {
          calls++;
          if (calls === failAt) throw boom;
          return signer.sign(chainHash);
        }
      };
      await assert.rejects(
        migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer: flaky, reviewDigest: preview.review_digest, now: 5000 }),
        error => error === boom
      );
      assert.equal(calls, failAt);
      assert.deepEqual(await tableCounts(db), before);
      const empty = await verifyCollectionChain(db, OWNER, COL);
      assert.equal(empty.status, 'verified');
      assert.equal(empty.verified_count, 0);
      assert.equal(empty.tip_seq, 0);
      // A subsequent run with a working signer succeeds on the unchanged target.
      const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 });
      assert.equal(manifest.coverage.length, versions);
      assert.equal(manifest.target.proposals, versions);
      assert.equal(manifest.target.receipts, versions);
      const chain = await verifyCollectionChain(db, OWNER, COL);
      assert.equal(chain.status, 'verified');
      assert.equal(chain.verified_count, versions);
      assert.equal(chain.tip_seq, versions);
      assert.equal(manifest.target.new_chain.tip_hash, chain.tip_hash);
    } finally { db.close(); }
  }
});

test('N5: invalid signature and tampered final chain roll back the destination exactly', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive();
  const preview = await previewLegacyMigration(migrationPrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  // Invalid signature on the second attestation, after two facts/receipts and one attestation were written.
  {
    const { db, signer } = await freshTarget();
    try {
      const before = await tableCounts(db);
      let calls = 0;
      const bad = { key_id: signer.key_id, sign: async chainHash => (++calls === 2 ? 'AAAA' : signer.sign(chainHash)) };
      await assert.rejects(
        migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer: bad, reviewDigest: preview.review_digest, now: 5000 }),
        error('SIGNATURE_INVALID')
      );
      assert.equal(calls, 2);
      assert.deepEqual(await tableCounts(db), before);
      const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 });
      assert.equal(manifest.coverage.length, 3);
      assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
    } finally { db.close(); }
  }
  // Final chain tampered by a trigger: migration reports MIGRATION_TARGET_TAMPERED and rolls back all writes.
  {
    const { db, signer } = await freshTarget();
    try {
      db.raw.exec(`CREATE TRIGGER test_tamper_last_att AFTER INSERT ON memory_receipt_attestations
        WHEN NEW.seq=3 BEGIN
          UPDATE memory_receipt_attestations SET signature_b64='AA'
          WHERE owner_id=NEW.owner_id AND collection_id=NEW.collection_id AND seq=1;
        END`);
      const before = await tableCounts(db);
      await assert.rejects(
        migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 }),
        error('MIGRATION_TARGET_TAMPERED')
      );
      assert.deepEqual(await tableCounts(db), before);
      db.raw.exec('DROP TRIGGER test_tamper_last_att');
      const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, trustedKey, expectedFingerprint: fingerprint, signer, reviewDigest: preview.review_digest, now: 5000 });
      assert.equal(manifest.target.new_chain.status, 'verified');
      assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified');
    } finally { db.close(); }
  }
});

test('N5: offline CLI preview is write-free and exact; migration requires reviewed digest, refuses post-review archive replacement, and preserves source', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive({ withArchivedRevocation: true });
  assert.equal(archive.key_revocations.length, 1);
  assert.equal(archive.revocation_thresholds.length, 1);
  const archivePath = join(dir, 'legacy-archive.json'), trustedPath = join(dir, 'trusted-key.json');
  const archiveText = JSON.stringify(archive, null, 2) + '\n';
  await writeFile(archivePath, archiveText);
  await writeFile(trustedPath, JSON.stringify(trustedKey, null, 2));
  const target = join(dir, 'target.sqlite'), manifest = join(dir, 'target.manifest.json'), keysDir = join(dir, 'keys');
  const run = args => spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'migrate-legacy', ...args], {
    encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
  });
  const base = ['--in', archivePath, '--owner-id', OWNER, '--collection', COL, '--trusted-key', trustedPath, '--fingerprint', fingerprint, '--allow-unverified-revocations'];
  const preview = run([...base, '--preview', '--json']);
  assert.equal(preview.status, 0, preview.stderr);
  const warning = /trusting the source key does not establish the provenance or authenticity of revocation metadata in the archive/;
  assert.match(preview.stderr, warning);
  assert.doesNotMatch(preview.stdout, warning, 'the presentation warning is outside the JSON and its digest');
  const pv = JSON.parse(preview.stdout);
  const apiPreview = await previewLegacyMigration(migrationPrincipal, archive, { trustedKey, expectedFingerprint: fingerprint });
  assert.deepEqual(pv, apiPreview);
  const { review_digest: digest, ...digestCore } = apiPreview;
  assert.equal(digest, await hash(JSON.stringify(digestCore)));
  assert.equal(pv.format, LEGACY_MIGRATION_REVIEW_FORMAT);
  assert.match(pv.review_digest, /^[0-9a-f]{64}$/);
  assert.equal(pv.entries.find(e => e.request_id === 'unsigned-3').content, 'Fictional gamma unsigned content.');
  assert.equal(pv.entries.find(e => e.request_id === 'unsigned-3').old_provenance, LEGACY_PROVENANCE.UNSIGNED);
  assert.ok(pv.entries.every(e => e.content !== undefined && e.old_provenance && e.proposal_digest));
  await assert.rejects(stat(target), error => error.code === 'ENOENT');
  await assert.rejects(stat(keysDir), error => error.code === 'ENOENT');
  const previewText = run([...base, '--preview']);
  assert.equal(previewText.status, 0, previewText.stderr);
  assert.match(previewText.stdout, warning);
  assert.match(previewText.stdout, /Fictional gamma unsigned content\./);
  assert.match(previewText.stdout, /Fictional beta legacy content\./);
  assert.match(previewText.stdout, new RegExp(pv.review_digest));

  const common = [...base, '--target', target, '--keys-dir', keysDir];
  const noDigest = run(common);
  assert.notEqual(noDigest.status, 0);
  assert.match(noDigest.stderr, /review-digest/);
  await assert.rejects(stat(target), error => error.code === 'ENOENT');
  const booleanApprove = run([...common, '--approve']);
  assert.notEqual(booleanApprove.status, 0);
  assert.match(booleanApprove.stderr, /--review-digest/);
  await assert.rejects(stat(target), error => error.code === 'ENOENT');
  const badFp = run(['--in', archivePath, '--owner-id', OWNER, '--collection', COL, '--trusted-key', trustedPath, '--fingerprint', '0'.repeat(64), '--preview']);
  assert.notEqual(badFp.status, 0);
  assert.match(badFp.stderr, /TRUSTED_KEY_FINGERPRINT_MISMATCH/);
  await assert.rejects(stat(target), error => error.code === 'ENOENT');

  // Replace unsigned content in the archive after review, recompute archive digests; old reviewed digest must fail before creating target/keys.
  const substituted = await substituteUnsignedContent(archive);
  const substitutedPath = join(dir, 'legacy-archive-substituted.json');
  const substitutedText = JSON.stringify(substituted, null, 2) + '\n';
  await writeFile(substitutedPath, substitutedText);
  const stale = run(['--in', substitutedPath, '--owner-id', OWNER, '--collection', COL, '--trusted-key', trustedPath, '--fingerprint', fingerprint, '--allow-unverified-revocations', '--target', target, '--keys-dir', keysDir, '--review-digest', pv.review_digest, '--json']);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /REVIEW_DIGEST_MISMATCH/);
  await assert.rejects(stat(target), error => error.code === 'ENOENT');
  await assert.rejects(stat(keysDir), error => error.code === 'ENOENT');

  // A fresh preview of the original archive yields the digest required for migration.
  const ok = run([...common, '--review-digest', pv.review_digest, '--manifest', manifest, '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.equal(out.status, 'migrated');
  assert.equal(out.target, target);
  assert.equal(out.new_chain.status, 'verified');
  assert.equal(out.review.review_digest, pv.review_digest);
  assert.equal(out.owner_approval.review_digest, pv.review_digest);
  assert.equal((await stat(manifest)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(archivePath, 'utf8'), archiveText);
  assert.deepEqual(await readFile(substitutedPath, 'utf8'), substitutedText);
  const manifestData = JSON.parse(await readFile(manifest, 'utf8'));
  assert.equal(manifestData.source_provenance.legacy_hash_only, 1);
  assert.equal(manifestData.source_provenance.legacy_v2_compact, 1);
  assert.equal(manifestData.review.review_digest, pv.review_digest);
  const db = await openLocalDb(target);
  try { assert.equal((await verifyCollectionChain(db, OWNER, COL)).status, 'verified'); } finally { db.close(); }
});

test('R8: independently authorized detached snapshot, fail-closed downgrade and digest-bound recovery', async () => {
  const { archive, trustedKey, fingerprint } = await legacySourceArchive({withArchivedRevocation:true});
  const authority = await generateOwnerKeyPair();
  const authorityFingerprint = await publicKeyFingerprint(authority.public_jwk);
  const manifest = {format:LEGACY_REVOCATION_MANIFEST_FORMAT,format_version:1,owner_id:OWNER,collection:COL,
    archive_sha256:archive.sha256,scope:'complete_revocation_snapshot',signer_key_id:authority.key_id,
    signer_fingerprint:authorityFingerprint,signature:'A'};
  manifest.signature = await signChainHash(authority.private_jwk, await hash(canonicalLegacyRevocationManifest(manifest)));
  const base = {trustedKey,expectedFingerprint:fingerprint};
  const proof = {revocationManifest:manifest,revocationTrustedKey:{public_jwk:authority.public_jwk},revocationFingerprint:authorityFingerprint};
  const noProof = await previewRaw(migrationPrincipal, archive, base);
  assert.equal(noProof.revocation_evidence.status,'legacy_unverified');
  assert.equal(noProof.entries.find(e=>e.request_id==='legacy-1').old_signature_verified,true);
  assert.equal(noProof.entries.find(e=>e.request_id==='legacy-1').old_verified,false);
  const reviewed = await previewRaw(migrationPrincipal, archive, {...base,...proof});
  assert.equal(reviewed.revocation_evidence.status,'authenticated_snapshot');
  assert.equal(reviewed.entries.find(e=>e.request_id==='legacy-1').old_verified,true);
  const override = await previewRaw(migrationPrincipal, archive, {...base,allowUnverifiedRevocations:true});
  assert.notEqual(override.review_digest,noProof.review_digest);
  assert.notEqual(override.review_digest,reviewed.review_digest);
  const {db,signer} = await freshTarget();
  try {
    const before = await tableCounts(db);
    await assert.rejects(migrateRaw(db,migrationPrincipal,{archive,...base,signer,reviewDigest:noProof.review_digest}),error('LEGACY_REVOCATION_PROOF_REQUIRED'));
    await assert.rejects(migrateRaw(db,migrationPrincipal,{archive,...base,allowUnverifiedRevocations:true,signer,reviewDigest:noProof.review_digest}),error('REVIEW_DIGEST_MISMATCH'));
    await assert.rejects(migrateRaw(db,migrationPrincipal,{archive,...base,allowUnverifiedRevocations:true,signer,reviewDigest:reviewed.review_digest}),error('REVIEW_DIGEST_MISMATCH'));
    assert.deepEqual(await tableCounts(db),before);
    const bads = [
      {...proof,revocationManifest:{...manifest,owner_id:'other'}},
      {...proof,revocationManifest:{...manifest,collection:'other'}},
      {...proof,revocationManifest:{...manifest,archive_sha256:'0'.repeat(64)}},
      {...proof,revocationManifest:{...manifest,format_version:2}},
      {...proof,revocationManifest:{...manifest,signature:'A'}},
      {...proof,revocationFingerprint:'0'.repeat(64)},
      {revocationManifest:manifest},
      {...proof,revocationTrustedKey:{public_jwk:authority.public_jwk,revoked_at_ms:1}}
    ];
    for (const bad of bads) {
      await assert.rejects(previewRaw(migrationPrincipal,archive,{...base,...bad,allowUnverifiedRevocations:true}));
      await assert.rejects(migrateRaw(db,migrationPrincipal,{archive,...base,...bad,allowUnverifiedRevocations:true,signer,reviewDigest:override.review_digest}));
    }
    const changed = structuredClone(archive);
    changed.key_revocations=[]; changed.revocation_thresholds=[]; changed.keys[0].revoked_at_ms=null;
    changed.sha256=await hash(canonicalVerifiable(changed));
    await assert.rejects(previewRaw(migrationPrincipal,changed,{...base,...proof,allowUnverifiedRevocations:true}),error('REVOCATION_MANIFEST_MISMATCH'));
    const duplicate=structuredClone(archive);
    duplicate.key_revocations.push(structuredClone(duplicate.key_revocations[0]));
    duplicate.sha256=await hash(canonicalVerifiable(duplicate));
    await assert.rejects(previewRaw(migrationPrincipal,duplicate,{...base,allowUnverifiedRevocations:true}),error('INVALID_LEGACY_ARCHIVE'));
    await assert.rejects(previewRaw(migrationPrincipal,archive,{...base,...proof,trustedKey:{...trustedKey,revoked_at_ms:1}}),error('LEGACY_KEY_REVOKED'));
    assert.deepEqual(await tableCounts(db),before);
    const result = await migrateRaw(db,migrationPrincipal,{archive,...base,...proof,signer,reviewDigest:reviewed.review_digest,now:5000});
    assert.equal(result.revocation_evidence.authenticated,true);
  } finally { db.close(); }
});

test('R8: snapshot inputs before asynchronous verification and refuse CLI side effects without proof or choice', async () => {
  const {archive,trustedKey,fingerprint}=await legacySourceArchive();
  const options={trustedKey,expectedFingerprint:fingerprint,allowUnverifiedRevocations:true};
  const expected=await previewRaw(migrationPrincipal,archive,options);
  const mutable=structuredClone(archive);
  const pending=previewRaw(migrationPrincipal,mutable,options);
  mutable.facts[0].versions[0].payload.content='changed after call';
  assert.deepEqual(await pending,expected);
  const mutableArchive=structuredClone(archive), mutableKey=structuredClone(trustedKey);
  const {db,signer}=await freshTarget();
  try {
    const applying=migrateRaw(db,migrationPrincipal,{archive:mutableArchive,trustedKey:mutableKey,expectedFingerprint:fingerprint,allowUnverifiedRevocations:true,signer,reviewDigest:expected.review_digest,now:5000});
    mutableArchive.facts[0].versions[0].payload.content='changed after migration call';
    mutableKey.public_jwk.x='altered';
    const migrated=await applying;
    assert.equal(migrated.review.review_digest,expected.review_digest);
    assert.equal(migrated.revocation_evidence.status,'legacy_unverified');
  } finally { db.close(); }
  const archivePath=join(dir,'archive.json'), keyPath=join(dir,'key.json'), target=join(dir,'target.sqlite'), keysDir=join(dir,'keys');
  await writeFile(archivePath,JSON.stringify(archive)); await writeFile(keyPath,JSON.stringify(trustedKey));
  const args=['--in',archivePath,'--owner-id',OWNER,'--collection',COL,'--trusted-key',keyPath,'--fingerprint',fingerprint];
  const run=a=>spawnSync(process.execPath,['--experimental-sqlite',CLI,'migrate-legacy',...a],{encoding:'utf8'});
  const preview=run([...args,'--preview','--json']);
  assert.equal(preview.status,0,preview.stderr);
  const digest=JSON.parse(preview.stdout).review_digest;
  const denied=run([...args,'--target',target,'--keys-dir',keysDir,'--review-digest',digest]);
  assert.notEqual(denied.status,0); assert.match(denied.stderr,/LEGACY_REVOCATION_PROOF_REQUIRED/);
  await assert.rejects(stat(target),e=>e.code==='ENOENT'); await assert.rejects(stat(keysDir),e=>e.code==='ENOENT');
  const incomplete=run([...args,'--allow-unverified-revocations','--revocation-manifest',archivePath,'--target',target,'--keys-dir',keysDir,'--review-digest',digest]);
  assert.notEqual(incomplete.status,0); assert.match(incomplete.stderr,/All revocation proof options are required/);
  await assert.rejects(stat(target),e=>e.code==='ENOENT'); await assert.rejects(stat(keysDir),e=>e.code==='ENOENT');
  const authority=await generateOwnerKeyPair(), authorityFingerprint=await publicKeyFingerprint(authority.public_jwk);
  const proof={format:LEGACY_REVOCATION_MANIFEST_FORMAT,format_version:1,owner_id:OWNER,collection:COL,archive_sha256:archive.sha256,
    scope:'complete_revocation_snapshot',signer_key_id:authority.key_id,signer_fingerprint:authorityFingerprint,signature:'A'};
  proof.signature=await signChainHash(authority.private_jwk,await hash(canonicalLegacyRevocationManifest(proof)));
  const proofPath=join(dir,'proof.json'), authorityPath=join(dir,'authority.json');
  await writeFile(proofPath,JSON.stringify(proof)); await writeFile(authorityPath,JSON.stringify({public_jwk:authority.public_jwk}));
  const proofArgs=['--revocation-manifest',proofPath,'--revocation-trusted-key',authorityPath,'--revocation-fingerprint',authorityFingerprint];
  const proofPreview=run([...args,...proofArgs,'--preview','--json']);
  assert.equal(proofPreview.status,0,proofPreview.stderr);
  assert.equal(JSON.parse(proofPreview.stdout).revocation_evidence.status,'authenticated_snapshot');
  await writeFile(proofPath,JSON.stringify({...proof,signature:'A'}));
  const invalid=run([...args,...proofArgs,'--allow-unverified-revocations','--target',target,'--keys-dir',keysDir,'--review-digest',digest]);
  assert.notEqual(invalid.status,0); assert.match(invalid.stderr,/REVOCATION_MANIFEST_SIGNATURE_INVALID/);
  await assert.rejects(stat(target),e=>e.code==='ENOENT'); await assert.rejects(stat(keysDir),e=>e.code==='ENOENT');
});

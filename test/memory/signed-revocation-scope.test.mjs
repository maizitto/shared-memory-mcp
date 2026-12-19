/** Fictional, ephemeral keys: collection scope must not weaken trusted-state validation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLocalDb } from '../../local/db.mjs';
import { applySignedRevocationImport } from '../../local/signed-revocation-import.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { generateOwnerKeyPair, publicKeyFingerprint, GENESIS_HASH, registerOwnerKey,
  revokeOwnerKey, attachReceiptAttestation } from '../../src/memory/attestation.mjs';
import { signSignedRevocation, verifySignedRevocation } from '../../src/memory/signed-revocation.mjs';

test('only declaration keys require a local sequence threshold for its collection', async () => {
  const [target, signer, third] = await Promise.all(Array.from({ length: 3 }, () => generateOwnerKeyPair()));
  const [targetFp, signerFp, thirdFp] = await Promise.all([target, signer, third].map(k => publicKeyFingerprint(k.public_jwk)));
  const record = (key, fingerprint, extra = {}) => ({
    key_id: key.key_id, public_jwk: key.public_jwk, fingerprint,
    owner_id: 'fictional-owner', revocation_mode: 'none',
    anchored: true, authorized_to_revoke: true, ...extra
  });
  const targetRecord = record(target, targetFp);
  const signerRecord = record(signer, signerFp);
  const unrelated = record(third, thirdFp, {
    revocation_mode: 'sequence',
    thresholds: [{ collection_id: 'other', cutoff_seq: 0, cutoff_hash: GENESIS_HASH }]
  });
  const declaration = await signSignedRevocation({
    kind: 'key_revocation', v: 1, alg: 'ES256', owner_id: 'fictional-owner', collection_id: 'shared',
    revoked_key_id: target.key_id, revoked_key_fingerprint: targetFp,
    cutoff_seq: 0, cutoff_hash: GENESIS_HASH, revoked_at_ms: 10,
    signer_key_id: signer.key_id, signer_key_fingerprint: signerFp
  }, signer.private_jwk);
  const verify = keys => verifySignedRevocation(declaration, {
    owner_id: 'fictional-owner', collection_id: 'shared', now: 20, keys
  });
  const baseline = await verify([targetRecord, signerRecord]);
  assert.equal(baseline.ok, true);
  assert.deepEqual(await verify([targetRecord, signerRecord, unrelated]), baseline);

  for (const keys of [
    [{ ...targetRecord, revocation_mode: 'sequence' }, signerRecord, unrelated],
    [targetRecord, { ...signerRecord, revocation_mode: 'sequence' }, unrelated],
    [targetRecord, signerRecord, { ...unrelated, fingerprint: '0'.repeat(64) }],
    [targetRecord, signerRecord, { ...unrelated, thresholds: [{ collection_id: 'other', cutoff_seq: -1, cutoff_hash: GENESIS_HASH }] }],
    [targetRecord, signerRecord, unrelated, unrelated]
  ]) {
    const result = await verify(keys);
    assert.equal(result.ok, false);
    assert.equal(result.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  }
  const revokedSigner = await verify([targetRecord, { ...signerRecord, revocation_mode: 'sequence',
    thresholds: [{ collection_id: 'shared', cutoff_seq: 0, cutoff_hash: GENESIS_HASH }] }, unrelated]);
  assert.equal(revokedSigner.reason_code, 'SIGNED_REVOCATION_SIGNER_REVOKED');
});

test('native SQLite import tightens the target despite an unrelated key revoked before collection creation', async t => {
  const db = await openLocalDb(':memory:');
  t.after(() => db.close());
  const owner = { owner_id: 'fictional-owner', subject: 'fictional-reviewer',
    collections: ['other', 'shared'], scopes: ['memory:read', 'memory:write', 'memory:approve'] };
  const [target, signer, third] = await Promise.all(Array.from({ length: 3 }, () => generateOwnerKeyPair()));
  for (const key of [target, signer, third]) {
    await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional' }, 100);
  }
  async function commit(collection, key) {
    const request_id = `request-${collection}`;
    const proposal = await proposeFact(db, owner, { collection, request_id, fact_id: `fact-${collection}`,
      operation: 'put', expected_version: 0, content: 'Fictional note', source: 'fictional',
      observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
    await approveProposal(db, owner, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
    await commitProposal(db, owner, { collection, proposal_id: proposal.proposal_id }, 'put');
    await attachReceiptAttestation(db, { owner_id: owner.owner_id, collection_id: collection,
      request_id, key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms: 1000 });
  }
  await commit('other', third);
  await revokeOwnerKey(db, { ...owner, collections: ['other'] }, { key_id: third.key_id }, 1500);
  await commit('shared', target);
  await revokeOwnerKey(db, owner, { key_id: target.key_id }, 2000);
  const threshold = key => db.raw.prepare(`SELECT collection_id, cutoff_seq FROM memory_attestation_revocation_thresholds
    WHERE owner_id=? AND key_id=? ORDER BY collection_id`).all(owner.owner_id, key.key_id).map(row => ({ ...row }));
  assert.deepEqual(threshold(third), [{ collection_id: 'other', cutoff_seq: 1 }]);
  assert.deepEqual(threshold(target).find(row => row.collection_id === 'shared'), { collection_id: 'shared', cutoff_seq: 1 });
  const signerFp = await publicKeyFingerprint(signer.public_jwk);
  const signed = await signSignedRevocation({
    kind: 'key_revocation', v: 1, alg: 'ES256', owner_id: owner.owner_id, collection_id: 'shared',
    revoked_key_id: target.key_id, revoked_key_fingerprint: await publicKeyFingerprint(target.public_jwk),
    cutoff_seq: 0, cutoff_hash: GENESIS_HASH, revoked_at_ms: 2000,
    signer_key_id: signer.key_id, signer_key_fingerprint: signerFp
  }, signer.private_jwk);
  const result = await applySignedRevocationImport(db, owner, signed, {
    now: 3000, trustProvider: async () => ({ anchors: [signerFp], authorized_revokers: [signerFp] })
  });
  assert.equal(result.ok, true);
  assert.equal(result.persisted, true);
  assert.deepEqual(threshold(target).find(row => row.collection_id === 'shared'), { collection_id: 'shared', cutoff_seq: 0 });
  assert.deepEqual(threshold(third), [{ collection_id: 'other', cutoff_seq: 1 }]);
});

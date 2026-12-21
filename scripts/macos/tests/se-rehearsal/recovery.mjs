// Offline, disposable exercise. The recovery authority is independent of the
// lost software key and is never read from the database or its backup.
import assert from 'node:assert/strict';
import { copyFileSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb, LOCAL_OWNER } from '../../../../local/db.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../../../local/runtime.mjs';
import { approveProposal, commitProposal, proposeFact } from '../../../../src/memory/ledger.mjs';
import {
  attachReceiptAttestation, generateOwnerKeyPair, publicKeyFingerprint,
  registerOwnerKey, revokeOwnerKey, verifyCollectionChain
} from '../../../../src/memory/attestation.mjs';
import { signSignedRevocation, verifySignedRevocation } from '../../../../src/memory/signed-revocation.mjs';

const collection = 'shared';
const owner = ownerPrincipal({ collections: [collection] });
const writer = assistantPrincipal({ client: 'fictional-recovery', collections: [collection] });
const record = async ({ public_jwk, key_id }) => ({
  public_jwk, key_id, fingerprint: await publicKeyFingerprint(public_jwk)
});

async function exerciseKey(db, key, label) {
  const { key_id, public_jwk, private_jwk } = key;
  await registerOwnerKey(db, owner, { key_id, public_jwk, label });
  const proposal = await proposeFact(db, writer, {
    collection, request_id: label, fact_id: `fixture.${label}`, expected_version: 0,
    operation: 'put', content: 'Fictional rehearsal', source: 'offline fixture'
  });
  const ref = { collection, proposal_id: proposal.proposal_id };
  await approveProposal(db, owner, { ...ref, expected_digest: proposal.digest });
  await commitProposal(db, writer, ref, 'put');
  await attachReceiptAttestation(db, { owner_id: LOCAL_OWNER, collection_id: collection,
    request_id: label, key_id, private_jwk, signed_at_ms: Date.now() });
}

export async function rehearseRecovery() {
  const dir = mkdtempSync(join(tmpdir(), 'smm-recovery-'));
  const source = join(dir, 'source.db'), backup = join(dir, 'backup.db'), restored = join(dir, 'restored.db');
  let db;
  try {
    const authority = await generateOwnerKeyPair();
    const signer = await record(authority);
    db = await openLocalDb(source);
    let lost = await generateOwnerKeyPair();
    await exerciseKey(db, lost, 'original');
    const target = await record(lost);
    lost = null;
    const tip = await verifyCollectionChain(db, LOCAL_OWNER, collection);
    assert.equal(tip.status, 'verified');
    assert.equal(db.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    db.close();
    db = null;
    copyFileSync(source, backup, constants.COPYFILE_EXCL);
    copyFileSync(backup, restored, constants.COPYFILE_EXCL);
    db = await openLocalDb(restored);
    assert.deepEqual(await verifyCollectionChain(db, LOCAL_OWNER, collection), tip);
    const scope = { owner_id: LOCAL_OWNER, collection_id: collection };
    const now = Date.now();
    const declaration = await signSignedRevocation({
      ...scope, kind: 'key_revocation', v: 1, alg: 'ES256', revoked_key_id: target.key_id,
      revoked_key_fingerprint: target.fingerprint, revoked_at_ms: now, cutoff_seq: tip.tip_seq,
      cutoff_hash: tip.tip_hash, signer_key_id: signer.key_id, signer_key_fingerprint: signer.fingerprint
    }, authority.private_jwk);
    const state = { ...scope, now, keys: [target, signer],
      chain_prefix: [{ seq: tip.tip_seq, chain_hash: tip.tip_hash }] };
    const denied = await verifySignedRevocation(declaration, state);
    assert.equal(denied.reason_code, 'SIGNED_REVOCATION_SIGNER_NOT_ANCHORED');
    const authorized = await verifySignedRevocation(declaration, {
      ...state, keys: [target, { ...signer, anchored: true, authorized_to_revoke: true }]
    });
    assert.equal(authorized.ok, true);
    const result = await revokeOwnerKey(db, owner, { key_id: target.key_id }, now);
    assert.equal(result.already_revoked, false);
    assert.equal(result.revocation_mode, 'sequence');
    assert.ok(result.thresholds.some(t => t.collection_id === collection && t.cutoff_hash === tip.tip_hash));
    await exerciseKey(db, await generateOwnerKeyPair(), 'replacement');
    const final = await verifyCollectionChain(db, LOCAL_OWNER, collection);
    assert.equal(final.status, 'verified');
    assert.equal(final.tip_seq, 2);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

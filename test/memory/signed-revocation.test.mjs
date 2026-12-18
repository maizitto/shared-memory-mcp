/** Lot G 0.9.2 isolated first phase: signed cross-device key-revocation declarations. Fictional keys/data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateOwnerKeyPair, publicKeyFingerprint, publicKeyId, GENESIS_HASH, signChainHash } from '../../src/memory/attestation.mjs';
import { hash } from '../../src/memory/ledger.mjs';
import {
  SIGNED_REVOCATION_DOMAIN, SIGNED_REVOCATION_KIND, SIGNED_REVOCATION_VERSION, SIGNED_REVOCATION_ALG,
  canonicalSignedRevocationInput, signedRevocationDigest, validateSignedRevocationDeclaration,
  signSignedRevocation, verifySignedRevocationSignature, verifySignedRevocation
} from '../../src/memory/signed-revocation.mjs';

const OWNER = 'owner-demo', COL = 'shared';
const hex = n => n.toString(16).padStart(64, '0');
const h5 = hex(0x55), h3 = hex(0x33), h6 = hex(0x66), h7 = hex(0x77);

let revokedPair, signerPair, otherPair, strangerPair;
let revokedFp, signerFp, otherFp, strangerFp;
test.before(async () => {
  revokedPair = await generateOwnerKeyPair();
  signerPair = await generateOwnerKeyPair();
  otherPair = await generateOwnerKeyPair();
  strangerPair = await generateOwnerKeyPair();
  revokedFp = await publicKeyFingerprint(revokedPair.public_jwk);
  signerFp = await publicKeyFingerprint(signerPair.public_jwk);
  otherFp = await publicKeyFingerprint(otherPair.public_jwk);
  strangerFp = await publicKeyFingerprint(strangerPair.public_jwk);
});

function record(pair, fingerprint, extra = {}) {
  return { key_id: pair.key_id, public_jwk: pair.public_jwk, fingerprint, created_at_ms: 100,
    revoked_at_ms: null, revocation_mode: 'none', anchored: true, authorized_to_revoke: true, ...extra };
}
function unsignedDeclaration({ revoked = revokedPair, revoked_key_fingerprint = revokedFp, signer = signerPair,
  signer_key_fingerprint = signerFp, owner_id = OWNER, collection_id = COL, cutoff_seq = 5, cutoff_hash = h5, revoked_at_ms = 1500 } = {}) {
  return { kind: SIGNED_REVOCATION_KIND, v: SIGNED_REVOCATION_VERSION, alg: SIGNED_REVOCATION_ALG,
    owner_id, collection_id, revoked_key_id: revoked.key_id, revoked_key_fingerprint,
    cutoff_seq, cutoff_hash, revoked_at_ms, signer_key_id: signer.key_id, signer_key_fingerprint };
}
async function signedDeclaration(options = {}, signWith = (options.signer ?? signerPair).private_jwk) {
  return await signSignedRevocation(unsignedDeclaration(options), signWith);
}
function localState(keys, { owner_id = OWNER, collection_id = COL, now = 2000, chain_prefix = [{ seq: 5, chain_hash: h5 }], ...extra } = {}) {
  return { owner_id, collection_id, now, keys, chain_prefix, ...extra };
}

test('contract: versioned ES256 domain-separated single-collection declaration binds owner/collection/keys/fingerprints/cutoff/time', async () => {
  const unsigned = unsignedDeclaration();
  const canonical = canonicalSignedRevocationInput(unsigned);
  const parsed = JSON.parse(canonical);
  assert.equal(parsed.domain, SIGNED_REVOCATION_DOMAIN);
  assert.deepEqual(Object.keys(parsed), ['domain', 'kind', 'v', 'alg', 'owner_id', 'collection_id', 'revoked_key_id',
    'revoked_key_fingerprint', 'cutoff_seq', 'cutoff_hash', 'revoked_at_ms', 'signer_key_id', 'signer_key_fingerprint']);
  assert.equal(parsed.kind, 'key_revocation');
  assert.equal(parsed.v, 1);
  assert.equal(parsed.alg, 'ES256');
  assert.equal('signature' in parsed, false);
  const digest = await signedRevocationDigest(unsigned);
  assert.equal(digest, await hash(canonical));
  const signed = await signSignedRevocation(unsigned, signerPair.private_jwk);
  assert.match(signed.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(validateSignedRevocationDeclaration(signed).owner_id, OWNER);
  assert.equal(await verifySignedRevocationSignature(signed, signerPair.public_jwk), true);
  assert.equal(await verifySignedRevocationSignature(signed, otherPair.public_jwk), false);

  // Domain separation: a signature over the same JSON without the domain does not verify as a declaration.
  const withoutDomain = JSON.parse(canonical); delete withoutDomain.domain;
  const wrongDomainSignature = await signChainHash(signerPair.private_jwk, await hash(JSON.stringify(withoutDomain)));
  assert.equal(await verifySignedRevocationSignature({ ...signed, signature: wrongDomainSignature }, signerPair.public_jwk), false);
  const wrongDomain = await verifySignedRevocation({ ...signed, signature: wrongDomainSignature },
    localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
  assert.equal(wrongDomain.status, 'rejected');
  assert.equal(wrongDomain.reason_code, 'SIGNED_REVOCATION_SIGNATURE_INVALID');

  // Every signed field is cryptographically bound: tampering invalidates the signature.
  for (const [field, value] of [['owner_id', 'other-owner'], ['collection_id', 'other'], ['cutoff_seq', 6], ['cutoff_hash', h6],
    ['revoked_at_ms', 1600], ['revoked_key_fingerprint', otherFp], ['signer_key_fingerprint', otherFp]]) {
    const tampered = { ...signed, [field]: value };
    assert.equal(await verifySignedRevocationSignature(tampered, signerPair.public_jwk), false, field);
  }
  // Wrong signing key cannot produce a valid declaration for the declared signer.
  const wrongKeySigned = { ...unsigned, signature: await signChainHash(otherPair.private_jwk, digest) };
  assert.equal(wrongKeySigned.signature === signed.signature, false);
  const wrongKeyResult = await verifySignedRevocation(wrongKeySigned, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
  assert.equal(wrongKeyResult.status, 'rejected');
  assert.equal(wrongKeyResult.reason_code, 'SIGNED_REVOCATION_SIGNATURE_INVALID');
  // Sign helper refuses a private JWK whose public half does not match the declared signer binding.
  await assert.rejects(signSignedRevocation(unsigned, otherPair.private_jwk), error => error.code === 'SIGNED_REVOCATION_SIGNER_KEY_MISMATCH');

  // Malformed shapes are refused, including multi-collection thresholds arrays or extra/missing fields.
  for (const bad of [null, [], 'x', { ...signed, v: 2 }, { ...signed, kind: 'purge' }, { ...signed, alg: 'none' },
    { ...signed, cutoff_seq: -1 }, { ...signed, cutoff_hash: 'zz' }, { ...signed, revoked_at_ms: 1.5 },
    { ...signed, signature: 'bad sig' }, { ...signed, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h5 }] },
    (() => { const x = { ...signed }; delete x.signer_key_fingerprint; return x; })()]) {
    assert.throws(() => validateSignedRevocationDeclaration(bad), error => error.code === 'SIGNED_REVOCATION_MALFORMED');
    const result = await verifySignedRevocation(bad, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason_code, 'SIGNED_REVOCATION_MALFORMED');
  }
  assert.equal(signed.v, SIGNED_REVOCATION_VERSION);
});

test('verifier: accepts authorized anchored different signer, binds trusted local state and rejects owner/collection/key/state mismatches', async () => {
  const signed = await signedDeclaration();
  const state = localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]);
  const result = await verifySignedRevocation(signed, state);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.equal(result.authoritative, true);
  assert.equal(result.restriction_only, false);
  assert.equal(result.self_revocation, false);
  assert.equal(result.reconciled, true);
  assert.equal(result.idempotent, false);
  assert.equal(result.reason_code, null);
  assert.deepEqual(result.effective, { owner_id: OWNER, collection_id: COL, revoked_key_id: revokedPair.key_id,
    revoked_key_fingerprint: revokedFp, declared_revoked_at_ms: 1500, effective_time_limit_ms: null,
    cutoff_seq: 5, cutoff_hash: h5, cutoff_source: 'declaration' });

  // Trusted state comes only from the caller: a valid signature still needs anchored, authorized signer.
  const notAnchored = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp, { anchored: false })]));
  assert.equal(notAnchored.ok, false); assert.equal(notAnchored.reason_code, 'SIGNED_REVOCATION_SIGNER_NOT_ANCHORED');
  const notAuthorized = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp, { authorized_to_revoke: false })]));
  assert.equal(notAuthorized.ok, false); assert.equal(notAuthorized.reason_code, 'SIGNED_REVOCATION_SIGNER_NOT_AUTHORIZED');
  const anchoredByList = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp, { anchored: false })], { anchors: [signerFp] }));
  assert.equal(anchoredByList.ok, true);

  // Signer currently revoked is never accepted retroactively, even if the revocation timestamp is after revoked_at_ms.
  for (const extra of [{ revocation_mode: 'legacy_time', revoked_at_ms: 1800 },
    { revocation_mode: 'legacy_time', revoked_at_ms: 1800 },
    { revocation_mode: 'sequence', revoked_at_ms: null, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h5 }] }]) {
    const revokedSigner = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp, extra)]));
    assert.equal(revokedSigner.ok, false, JSON.stringify(extra));
    assert.equal(revokedSigner.reason_code, 'SIGNED_REVOCATION_SIGNER_REVOKED');
  }

  // Owner/collection/trusted-state bindings.
  const ownerMismatch = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)], { owner_id: 'other-owner' }));
  assert.equal(ownerMismatch.reason_code, 'SIGNED_REVOCATION_OWNER_MISMATCH');
  const collectionMismatch = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)], { collection_id: 'other' }));
  assert.equal(collectionMismatch.reason_code, 'SIGNED_REVOCATION_COLLECTION_MISMATCH');
  const unknownRevoked = await verifySignedRevocation(signed, localState([record(signerPair, signerFp)]));
  assert.equal(unknownRevoked.reason_code, 'SIGNED_REVOCATION_REVOKED_KEY_UNKNOWN');
  const revokedMismatch = await verifySignedRevocation(signed, localState([record(revokedPair, otherFp), record(signerPair, signerFp)]));
  assert.equal(revokedMismatch.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const revokedWrongKey = await verifySignedRevocation(signed, localState([{ ...record(revokedPair, revokedFp), public_jwk: otherPair.public_jwk }, record(signerPair, signerFp)]));
  assert.equal(revokedWrongKey.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const unknownSigner = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp)]));
  assert.equal(unknownSigner.reason_code, 'SIGNED_REVOCATION_SIGNER_KEY_UNKNOWN');
  const wrongSignerFingerprint = await verifySignedRevocation({ ...signed, signer_key_fingerprint: otherFp }, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
  assert.equal(wrongSignerFingerprint.ok, false);
  const wrongRevokedFingerprint = await verifySignedRevocation({ ...signed, revoked_key_fingerprint: otherFp }, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
  assert.equal(wrongRevokedFingerprint.reason_code, 'SIGNED_REVOCATION_REVOKED_KEY_MISMATCH');

  // Trusted-state validation failures and invalid timestamps.
  for (const badState of [null, {}, localState([record(revokedPair, revokedFp)], { now: -1 }), localState([record(revokedPair, revokedFp)], { owner_id: 'bad owner!' }), localState([record(revokedPair, revokedFp), record(revokedPair, revokedFp)]),
    localState([record(revokedPair, revokedFp, { key_id: 'k-' + '0'.repeat(24) }), record(signerPair, signerFp)])]) {
    const bad = await verifySignedRevocation(signed, badState);
    assert.equal(bad.ok, false);
    assert.equal(bad.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  }
  const future = await signedDeclaration({ revoked_at_ms: 2500 });
  assert.equal((await verifySignedRevocation(future, state)).reason_code, 'SIGNED_REVOCATION_TIME_INVALID');
  const beforeKey = await signedDeclaration({ revoked_at_ms: 50 });
  assert.equal((await verifySignedRevocation(beforeKey, state)).reason_code, 'SIGNED_REVOCATION_TIME_INVALID');

  // Single-collection declaration: another collection threshold in trusted state never leaks into the result or acceptance.
  const otherThreshold = [{ collection_id: 'aurora', cutoff_seq: 2, cutoff_hash: h3 }, { collection_id: COL, cutoff_seq: 5, cutoff_hash: h5 }];
  const scoped = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: otherThreshold }), record(signerPair, signerFp)]));
  assert.equal(scoped.ok, true);
  assert.equal(JSON.stringify(scoped).includes('aurora'), false);
  const crossCollection = await signedDeclaration({ collection_id: 'aurora' });
  const crossResult = await verifySignedRevocation(crossCollection, localState([record(revokedPair, revokedFp), record(signerPair, signerFp)]));
  assert.equal(crossResult.ok, false);
  assert.equal(crossResult.reason_code, 'SIGNED_REVOCATION_COLLECTION_MISMATCH');
  assert.equal(JSON.stringify(crossResult).includes('cutoff_seq'), false, 'cross-collection declaration is not adopted or echoed as effective');
});

test('self-revocation is only a restrictive statement and never authoritative, anchored or not', async () => {
  const unsigned = unsignedDeclaration({ signer: revokedPair, signer_key_fingerprint: revokedFp, revoked_key_fingerprint: revokedFp });
  const signed = await signSignedRevocation(unsigned, revokedPair.private_jwk);
  const anonymous = record(revokedPair, revokedFp, { anchored: false, authorized_to_revoke: false });
  const state = localState([anonymous], { chain_prefix: [{ seq: 5, chain_hash: h5 }] });
  const result = await verifySignedRevocation(signed, state);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'restriction_only');
  assert.equal(result.authoritative, false);
  assert.equal(result.restriction_only, true);
  assert.equal(result.self_revocation, true);
  assert.equal(result.reconciled, true);
  assert.equal(result.effective.cutoff_seq, 5);
  assert.equal(result.effective.cutoff_hash, h5);
  const anchored = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp)], { anchors: [revokedFp] }));
  assert.equal(anchored.authoritative, false);
  assert.equal(anchored.restriction_only, true);
  // A self-declaration cannot bind another key's fingerprint or be validly signed by another key.
  const badBinding = { ...signed, signer_key_fingerprint: signerFp };
  assert.equal((await verifySignedRevocation(badBinding, state)).status, 'rejected');
  const signedByOther = { ...unsigned, signature: await signChainHash(otherPair.private_jwk, await signedRevocationDigest(unsigned)) };
  assert.equal((await verifySignedRevocation(signedByOther, state)).reason_code, 'SIGNED_REVOCATION_SIGNATURE_INVALID');
});

test('minimum rule: never loosens local revocation, preserves legacy_time and local sequence, same seq different hash is conflict', async () => {
  const signed = await signedDeclaration({ cutoff_seq: 5, cutoff_hash: h5 });
  const prefix = [{ seq: 3, chain_hash: h3 }, { seq: 5, chain_hash: h5 }, { seq: 7, chain_hash: h7 }];
  const base = [record(signerPair, signerFp)];

  // Local sequence threshold is already stricter (lower seq): keep local, do not adopt weaker declaration.
  const stricterLocal = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 3, cutoff_hash: h3 }] }), ...base], { chain_prefix: prefix }));
  assert.equal(stricterLocal.ok, true);
  assert.equal(stricterLocal.effective.cutoff_seq, 3);
  assert.equal(stricterLocal.effective.cutoff_hash, h3);
  assert.equal(stricterLocal.effective.cutoff_source, 'local');
  assert.equal(stricterLocal.idempotent, false);
  assert.equal(stricterLocal.authoritative, true);

  // Local threshold is weaker (higher seq): declared stricter cutoff is adopted.
  const weakerLocal = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 7, cutoff_hash: h7 }] }), ...base], { chain_prefix: prefix }));
  assert.equal(weakerLocal.ok, true);
  assert.equal(weakerLocal.effective.cutoff_seq, 5);
  assert.equal(weakerLocal.effective.cutoff_hash, h5);
  assert.equal(weakerLocal.effective.cutoff_source, 'declaration');

  // Replay/idempotence: same local threshold yields the same accepted result with idempotent=true.
  const equal = localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h5 }] }), ...base], { chain_prefix: prefix });
  const replay1 = await verifySignedRevocation(signed, equal);
  const replay2 = await verifySignedRevocation(signed, equal);
  assert.equal(replay1.ok, true);
  assert.equal(replay1.idempotent, true);
  assert.equal(replay1.effective.cutoff_source, 'equal');
  assert.deepEqual(replay2, replay1);

  // Same seq with a different hash is a conflict in the local threshold and cannot merge branches.
  const localDifferentHash = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h6 }] }), ...base], { chain_prefix: prefix }));
  assert.equal(localDifferentHash.ok, false);
  assert.equal(localDifferentHash.status, 'conflict');
  assert.equal(localDifferentHash.reconciled, false);
  assert.equal(localDifferentHash.reason_code, 'SIGNED_REVOCATION_CUTOFF_CONFLICT');
  assert.equal(localDifferentHash.effective, null);
  const localConflictWithoutPrefix = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h6 }] }), ...base], { chain_prefix: [] }));
  assert.equal(localConflictWithoutPrefix.status, 'conflict');

  // Local legacy_time revocation is never replaced by a sequence cutoff: both constraints are preserved.
  // The declared peer instant is recorded separately and never becomes an effective time authority:
  // legacy_time accepts signedAt < revokedAt, so a later value would be MORE permissive, not stricter.
  const legacyLocal = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'legacy_time', revoked_at_ms: 1200 }), ...base], { chain_prefix: prefix }));
  assert.equal(legacyLocal.ok, true);
  assert.equal(legacyLocal.effective.declared_revoked_at_ms, 1500);
  assert.equal(legacyLocal.effective.effective_time_limit_ms, 1200);
  assert.ok(legacyLocal.effective.effective_time_limit_ms <= 1200, 'effective limit is never later than local legacy time');
  assert.equal(legacyLocal.effective.cutoff_seq, 5);
  assert.equal(legacyLocal.effective.cutoff_hash, h5);
  // Even if the declaration time is earlier, it is not promoted to authority; the local legacy limit stays exact.
  const earlierDecl = await signedDeclaration({ cutoff_seq: 5, cutoff_hash: h5, revoked_at_ms: 900 });
  const legacyEarlier = await verifySignedRevocation(earlierDecl, localState([record(revokedPair, revokedFp, { revocation_mode: 'legacy_time', revoked_at_ms: 1200 }), ...base], { chain_prefix: prefix }));
  assert.equal(legacyEarlier.ok, true);
  assert.equal(legacyEarlier.effective.declared_revoked_at_ms, 900);
  assert.equal(legacyEarlier.effective.effective_time_limit_ms, 1200);
  assert.equal(legacyEarlier.effective.cutoff_seq, 5);
  // Without a local legacy_time, the peer timestamp remains declared metadata only (effective time limit null).
  const metadataOnly = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp), ...base], { chain_prefix: prefix }));
  assert.equal(metadataOnly.ok, true);
  assert.equal(metadataOnly.effective.declared_revoked_at_ms, 1500);
  assert.equal(metadataOnly.effective.effective_time_limit_ms, null);
});

test('local sequence revocation without a threshold for this collection stays fail-closed and is never loosened by a remote declaration', async () => {
  const signed = await signedDeclaration({ cutoff_seq: 5, cutoff_hash: h5 });
  const prefix = [{ seq: 5, chain_hash: h5 }];
  const base = [record(signerPair, signerFp)];
  const cases = [
    record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [] }),
    record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000,
      thresholds: [{ collection_id: 'aurora', cutoff_seq: 1, cutoff_hash: h3 }] }),
    record(revokedPair, revokedFp, { revocation_mode: undefined, seq_revocation: 1, revoked_at_ms: 1000, thresholds: [] }),
    record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, cutoff_seq: 5, cutoff_hash: h5 })
  ];
  for (const revoked of cases) {
    // Remove accidental cutoff fields cases: the record must not carry a threshold through unrelated property names.
    const safeRevoked = revoked.revocation_mode === 'sequence' && revoked.cutoff_seq !== undefined
      ? { ...revoked, revocation_mode: 'sequence', thresholds: [] } : revoked;
    const result = await verifySignedRevocation(signed, localState([safeRevoked, ...base], { chain_prefix: prefix }));
    assert.equal(result.ok, false, JSON.stringify(safeRevoked));
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason_code, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    assert.equal(result.effective, null);
  }
  // Local sequence revocation with a valid local threshold still applies the restrictive minimum normally.
  const withThreshold = await verifySignedRevocation(signed, localState([record(revokedPair, revokedFp, { revocation_mode: 'sequence', revoked_at_ms: 1000, thresholds: [{ collection_id: COL, cutoff_seq: 5, cutoff_hash: h5 }] }), ...base], { chain_prefix: prefix }));
  assert.equal(withThreshold.ok, true);
  assert.equal(withThreshold.idempotent, true);
});

test('cutoff verification against trusted local prefix: unverifiable is unreconciled, hash conflict is conflict, genesis is fixed', async () => {
  const signed = await signedDeclaration({ cutoff_seq: 5, cutoff_hash: h5 });
  const keys = [record(revokedPair, revokedFp), record(signerPair, signerFp)];

  const missing = await verifySignedRevocation(signed, localState(keys, { chain_prefix: [] }));
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'unreconciled');
  assert.equal(missing.reconciled, false);
  assert.equal(missing.reason_code, 'SIGNED_REVOCATION_CUTOFF_UNVERIFIABLE');
  assert.equal(missing.effective, null);

  const prefixMismatch = await verifySignedRevocation(signed, localState(keys, { chain_prefix: [{ seq: 5, chain_hash: h6 }] }));
  assert.equal(prefixMismatch.ok, false);
  assert.equal(prefixMismatch.status, 'conflict');
  assert.equal(prefixMismatch.reconciled, false);
  assert.equal(prefixMismatch.reason_code, 'SIGNED_REVOCATION_CUTOFF_CONFLICT');

  // cutoff_seq 0 must be the fixed genesis hash; it is verifiable without a prefix entry.
  const genesisDecl = await signedDeclaration({ cutoff_seq: 0, cutoff_hash: GENESIS_HASH });
  const genesis = await verifySignedRevocation(genesisDecl, localState(keys, { chain_prefix: [] }));
  assert.equal(genesis.ok, true);
  assert.equal(genesis.effective.cutoff_seq, 0);
  assert.equal(genesis.effective.cutoff_hash, GENESIS_HASH);
  const badGenesis = await signedDeclaration({ cutoff_seq: 0, cutoff_hash: h5 });
  assert.equal((await verifySignedRevocation(badGenesis, localState(keys, { chain_prefix: [] }))).status, 'conflict');
  const conflictingGenesisPrefix = await verifySignedRevocation(genesisDecl, localState(keys, { chain_prefix: [{ seq: 0, chain_hash: h5 }] }));
  assert.equal(conflictingGenesisPrefix.status, 'conflict');
});

test('purity and Worker-safe constraints: no Node imports/Buffer, no input mutation, rejected malformed input never throws', async () => {
  const source = await readFile(new URL('../../src/memory/signed-revocation.mjs', import.meta.url), 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(/\bBuffer\b/.test(source), false);
  assert.equal(/process\.|globalThis\.process|node:crypto/.test(source), false);

  const signed = await signedDeclaration();
  const state = deepFreeze(localState([record(revokedPair, revokedFp), record(signerPair, signerFp)], { chain_prefix: [{ seq: 5, chain_hash: h5 }] }));
  const frozenDecl = deepFreeze(structuredClone(signed));
  const beforeDecl = JSON.stringify(frozenDecl), beforeState = JSON.stringify(state);
  const a = await verifySignedRevocation(frozenDecl, state);
  const b = await verifySignedRevocation(frozenDecl, state);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(frozenDecl), beforeDecl);
  assert.equal(JSON.stringify(state), beforeState);
  for (const bad of [undefined, 0, [], {}, { ...signed, signature: '' }]) {
    const result = await verifySignedRevocation(bad, state);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
  }
});

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

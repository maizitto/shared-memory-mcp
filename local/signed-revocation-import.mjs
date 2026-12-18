/**
 * Local opt-in application of verified cross-device signed key-revocation declarations (0.9.2 G2).
 * No Worker/public sync protocol change, no CLI provisioning, no anchor-store integration here:
 * the trusted anchor/authorization state is injected by a trusted local provider contract.
 * Decision (read-only verification) is separate from persistence (locked recheck + native threshold update).
 */
import { MemoryError, authorize, identifier, strict } from '../src/memory/ledger.mjs';
import { ATTESTATION_ALG, GENESIS_HASH, keyRevocationMode, verifyCollectionChain } from '../src/memory/attestation.mjs';
import { verifySignedRevocation } from '../src/memory/signed-revocation.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeInt = value => Number.isSafeInteger(value) && value >= 0;

function assertDatabase(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') fail('SIGNED_REVOCATION_UNSUPPORTED_DATABASE');
}

async function rows(db, sql, ...args) {
  try { return (await db.prepare(sql).bind(...args).all()).results ?? []; }
  catch (error) {
    if (/no such table/i.test(String(error?.message ?? error))) fail('SIGNED_REVOCATION_UNSUPPORTED_DATABASE');
    throw error;
  }
}

async function resolveNow(now) {
  const value = typeof now === 'function' ? now() : (now ?? Date.now());
  if (!safeInt(value)) fail('SIGNED_REVOCATION_IMPORT_CLOCK_INVALID');
  return value;
}

function authorizeRequest(principal, declaration, options) {
  const collection = options.collection !== undefined ? options.collection
    : (isObj(declaration) ? declaration.collection_id : undefined);
  if (typeof collection !== 'string' || !collection) fail('INVALID_IDENTIFIER');
  const [owner, col] = authorize(principal, collection, 'memory:approve');
  identifier(col);
  return { owner, collection: col };
}

/**
 * Explicit trusted-provider contract: only { anchors, authorized_revokers } full SHA-256 fingerprints.
 * It is supplied by the local caller (never by the declaration/bundle) and scoped by the context argument.
 */
async function loadTrustProvider(provider, context) {
  if (!provider) fail('SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED');
  let trust;
  try {
    if (typeof provider === 'function') trust = await provider(Object.freeze({ ...context }));
    else if (typeof provider.getTrustedRevocationState === 'function') trust = await provider.getTrustedRevocationState(Object.freeze({ ...context }));
    else if (typeof provider.getTrust === 'function') trust = await provider.getTrust(Object.freeze({ ...context }));
    else fail('SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED');
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED') throw error;
    fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
  }
  if (!isObj(trust)) fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
  if (Object.keys(trust).some(key => !['anchors', 'authorized_revokers'].includes(key))) fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
  const normalize = value => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 512) fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string' || !HEX64.test(item)) fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
      if (!out.includes(item)) out.push(item);
    }
    return out.sort();
  };
  return { anchors: normalize(trust.anchors), authorized_revokers: normalize(trust.authorized_revokers) };
}

/** Read all local state that chain verification and native revocation enforcement depend on, in fixed order. */
async function readRawSnapshot(db, owner, collection) {
  const receiptRows = await rows(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? ORDER BY committed_at_ms,request_id', owner, collection);
  const receiptAtts = await rows(db, 'SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', owner, collection);
  const versions = await rows(db, 'SELECT fact_id,version,operation,actor,recorded_at_ms,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? ORDER BY fact_id,version', owner, collection);
  const facts = await rows(db, 'SELECT id,version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? ORDER BY id', owner, collection);
  const keys = await rows(db, 'SELECT * FROM memory_attestation_keys WHERE owner_id=? ORDER BY key_id', owner);
  const purges = await rows(db, 'SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? ORDER BY fact_id', owner, collection);
  const purgeAtts = await rows(db, 'SELECT * FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', owner, collection);
  const revocations = await rows(db, 'SELECT * FROM memory_attestation_key_revocations WHERE owner_id=? ORDER BY key_id', owner);
  const thresholds = await rows(db, 'SELECT * FROM memory_attestation_revocation_thresholds WHERE owner_id=? ORDER BY key_id,collection_id', owner);
  return { receiptRows, receiptAtts, versions, facts, keys, purges, purgeAtts, revocations, thresholds,
    snapshot: JSON.stringify({ receiptRows, receiptAtts, versions, facts, keys, purges, purgeAtts, revocations, thresholds }) };
}

function buildTrustedState(raw, { owner, collection, now, trust }) {
  const revocations = new Map(raw.revocations.map(row => [row.key_id, row]));
  const thresholdsByKey = new Map();
  for (const row of raw.thresholds) {
    if (row.collection_id !== collection) continue;
    const list = thresholdsByKey.get(row.key_id) ?? [];
    list.push({ collection_id: row.collection_id, cutoff_seq: row.cutoff_seq, cutoff_hash: row.cutoff_hash });
    thresholdsByKey.set(row.key_id, list);
  }
  const keys = raw.keys.map(row => {
    if (row.alg !== ATTESTATION_ALG) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
    let public_jwk;
    try { public_jwk = JSON.parse(row.public_key_jwk); } catch { fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID'); }
    const revocation = revocations.get(row.key_id) ?? null;
    const mode = keyRevocationMode(row, revocation);
    return {
      key_id: row.key_id, public_jwk, created_at_ms: row.created_at_ms, revoked_at_ms: row.revoked_at_ms,
      revocation_mode: mode,
      ...(revocation ? { seq_revocation: revocation.seq_revocation, revocation: { seq_revocation: revocation.seq_revocation, revoked_at_ms: revocation.revoked_at_ms } } : {}),
      thresholds: thresholdsByKey.get(row.key_id) ?? []
    };
  });
  const chainRows = [
    ...raw.receiptAtts.map(row => ({ seq: row.seq, prev_hash: row.prev_hash, chain_hash: row.chain_hash })),
    ...raw.purgeAtts.map(row => ({ seq: row.seq, prev_hash: row.prev_hash, chain_hash: row.chain_hash }))
  ].sort((a, b) => a.seq - b.seq);
  const chain_prefix = [];
  let previous = GENESIS_HASH, expected = 1;
  for (const row of chainRows) {
    if (!Number.isSafeInteger(row.seq) || row.seq !== expected || row.prev_hash !== previous
      || typeof row.chain_hash !== 'string' || !HEX64.test(row.chain_hash)) fail('SIGNED_REVOCATION_LOCAL_CHAIN_INVALID');
    chain_prefix.push({ seq: row.seq, chain_hash: row.chain_hash });
    previous = row.chain_hash; expected++;
  }
  return { owner_id: owner, collection_id: collection, now, keys, anchors: trust.anchors, authorized_revokers: trust.authorized_revokers, chain_prefix };
}

/** Verify the local collection chain prefix is canonical/integral and build the verifier trusted state. */
async function loadVerifiedLocalState(db, { owner, collection, now, provider }) {
  assertDatabase(db);
  const before = await readRawSnapshot(db, owner, collection);
  let chain;
  try { chain = await verifyCollectionChain(db, owner, collection); }
  catch (error) {
    if (error instanceof MemoryError) throw error;
    fail('SIGNED_REVOCATION_LOCAL_CHAIN_INVALID');
  }
  if (!chain || chain.status === 'tampered') fail('SIGNED_REVOCATION_LOCAL_CHAIN_INVALID');
  // The provider await is covered by the after-snapshot comparison: if local rows changed meanwhile, fail closed.
  const trust = await loadTrustProvider(provider, { owner_id: owner, collection_id: collection, now });
  const after = await readRawSnapshot(db, owner, collection);
  if (before.snapshot !== after.snapshot) fail('SIGNED_REVOCATION_STATE_CHANGED');
  const trustedState = buildTrustedState(after, { owner, collection, now, trust });
  return { trustedState, rawSnapshot: after.snapshot, trustSnapshot: JSON.stringify(trust) };
}

function summarizeImport({ decision, declaration, trustedState, owner, collection }) {
  const base = {
    owner_id: owner, collection_id: collection,
    revoked_key_id: isObj(declaration) ? declaration.revoked_key_id ?? null : null,
    revoked_key_fingerprint: isObj(declaration) ? declaration.revoked_key_fingerprint ?? null : null,
    signer_key_id: isObj(declaration) ? declaration.signer_key_id ?? null : null,
    signer_key_fingerprint: isObj(declaration) ? declaration.signer_key_fingerprint ?? null : null,
    decision_only: true, verified: decision.ok === true, would_update: false, applied: false, persisted: false,
    action: 'none', effective: decision.effective ?? null, verification: decision
  };
  if (!decision.ok) {
    return { ...base, ok: false, status: decision.status, reconciled: decision.reconciled === true,
      idempotent: decision.idempotent === true, authoritative: decision.authoritative === true,
      restriction_only: decision.restriction_only === true, self_revocation: decision.self_revocation === true,
      reason_code: decision.reason_code, action: 'none' };
  }
  if (decision.self_revocation || decision.restriction_only) {
    return { ...base, ok: false, status: 'refused', reconciled: true, idempotent: decision.idempotent === true,
      authoritative: false, restriction_only: true, self_revocation: true,
      reason_code: 'SIGNED_REVOCATION_SELF_NOT_PERSISTABLE', action: 'refused' };
  }
  const localRecord = trustedState.keys.find(key => key.key_id === declaration.revoked_key_id);
  if (!localRecord) {
    return { ...base, ok: false, status: 'refused', reconciled: true, idempotent: false, authoritative: true,
      restriction_only: false, self_revocation: false,
      reason_code: 'SIGNED_REVOCATION_PER_COLLECTION_UNREPRESENTABLE', action: 'refused' };
  }
  if (localRecord.revocation_mode === 'legacy_time') {
    return { ...base, ok: false, status: 'refused', reconciled: true, idempotent: decision.idempotent === true,
      authoritative: true, restriction_only: false, self_revocation: false,
      reason_code: 'SIGNED_REVOCATION_LEGACY_TIME_UNREPRESENTABLE', action: 'refused' };
  }
  if (localRecord.revocation_mode !== 'sequence' || !Array.isArray(localRecord.thresholds) || localRecord.thresholds.length === 0) {
    return { ...base, ok: false, status: 'refused', reconciled: true, idempotent: decision.idempotent === true,
      authoritative: true, restriction_only: false, self_revocation: false,
      reason_code: 'SIGNED_REVOCATION_PER_COLLECTION_UNREPRESENTABLE', action: 'refused' };
  }
  const source = decision.effective?.cutoff_source;
  if (!['declaration', 'local', 'equal'].includes(source)) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
  if (source === 'declaration') {
    return { ...base, ok: true, status: decision.status, reconciled: true, idempotent: false,
      authoritative: decision.authoritative === true, restriction_only: false, self_revocation: false,
      reason_code: null, action: 'update_threshold', would_update: true };
  }
  // Local stricter threshold kept (source 'local') or equal threshold replay (source 'equal') — no write.
  return { ...base, ok: true, status: decision.status, reconciled: true,
    idempotent: source === 'equal' || decision.idempotent === true,
    authoritative: decision.authoritative === true, restriction_only: false, self_revocation: false,
    reason_code: null, action: 'none' };
}

async function evaluateInternal(db, { owner, collection, now, declaration, options }) {
  const loaded = await loadVerifiedLocalState(db, { owner, collection, now, provider: options.trustProvider });
  const decision = await verifySignedRevocation(declaration, loaded.trustedState);
  const result = summarizeImport({ decision, declaration, trustedState: loaded.trustedState, owner, collection });
  return { result, trustedState: loaded.trustedState, rawSnapshot: loaded.rawSnapshot, trustSnapshot: loaded.trustSnapshot };
}

/**
 * Read-only decision: verifies the declaration against trusted local provider state and the canonical local
 * chain prefix, and reports whether persistence would update the native threshold. Never writes.
 */
export async function evaluateSignedRevocationImport(db, principal, declaration, options = {}) {
  strict(options, ['collection', 'now', 'trustProvider'], []);
  assertDatabase(db);
  const { owner, collection } = authorizeRequest(principal, declaration, options);
  const now = await resolveNow(options.now);
  const { result } = await evaluateInternal(db, { owner, collection, now, declaration, options });
  return { ...result, decision_only: true };
}

/**
 * Apply an authorized declaration with native-state persistence when safely representable:
 * only an already sequence-revoked key with a threshold for this collection can be tightened (lower cutoff_seq).
 * Legacy-time, per-collection-unrepresentable/none, self-revocation, conflicts, unreconciled or rejected
 * declarations write nothing. The decision is rechecked under a local SQLite write lock against the complete
 * state snapshot and injected trust provider after awaits before a conditional monotonic threshold update.
 */
export async function applySignedRevocationImport(db, principal, declaration, options = {}) {
  strict(options, ['collection', 'now', 'trustProvider'], []);
  assertDatabase(db);
  if (typeof db.raw?.exec !== 'function' || typeof db.raw?.prepare !== 'function') fail('SIGNED_REVOCATION_UNSUPPORTED_DATABASE');
  const { owner, collection } = authorizeRequest(principal, declaration, options);
  const now = await resolveNow(options.now);
  const evaluation = await evaluateInternal(db, { owner, collection, now, declaration, options });
  const baseResult = { ...evaluation.result, decision_only: false };
  if (!evaluation.result.would_update) return baseResult;
  let inTransaction = false;
  try {
    db.raw.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    // Recheck the injected trusted state and complete local snapshot under the write lock after every await.
    const trustNow = await loadTrustProvider(options.trustProvider, { owner_id: owner, collection_id: collection, now });
    if (JSON.stringify(trustNow) !== evaluation.trustSnapshot) fail('SIGNED_REVOCATION_STATE_CHANGED');
    const rawNow = await readRawSnapshot(db, owner, collection);
    if (rawNow.snapshot !== evaluation.rawSnapshot) fail('SIGNED_REVOCATION_STATE_CHANGED');
    // Re-evaluate the revocation declaration against the locked snapshot before touching the native table.
    const trustedNow = buildTrustedState(rawNow, { owner, collection, now, trust: trustNow });
    const decisionNow = await verifySignedRevocation(declaration, trustedNow);
    // Verification awaits WebCrypto; recheck the complete snapshot after it before the monotonic update.
    const rawAfterDecision = await readRawSnapshot(db, owner, collection);
    if (rawAfterDecision.snapshot !== rawNow.snapshot) fail('SIGNED_REVOCATION_STATE_CHANGED');
    const summaryNow = summarizeImport({ decision: decisionNow, declaration, trustedState: trustedNow, owner, collection });
    const effective = evaluation.result.effective;
    if (!summaryNow.would_update || !effective || summaryNow.effective?.cutoff_seq !== effective.cutoff_seq
      || summaryNow.effective?.cutoff_hash !== effective.cutoff_hash
      || !Number.isSafeInteger(effective.cutoff_seq) || !HEX64.test(String(effective.cutoff_hash ?? ''))) {
      fail('SIGNED_REVOCATION_STATE_CHANGED');
    }
    // Monotonic conditional update: only a strictly lower cutoff_seq (stricter) can be written for this
    // owner/key/collection row. No key row, revocation row, other collection or other key is touched.
    const updated = await db.prepare(`UPDATE memory_attestation_revocation_thresholds
      SET cutoff_seq=?, cutoff_hash=?
      WHERE owner_id=? AND key_id=? AND collection_id=? AND cutoff_seq>?`).bind(
      effective.cutoff_seq, effective.cutoff_hash, owner, evaluation.result.revoked_key_id, collection, effective.cutoff_seq).run();
    if ((updated?.meta?.changes ?? 0) !== 1) fail('SIGNED_REVOCATION_STATE_CHANGED');
    db.raw.exec('COMMIT');
    inTransaction = false;
    return { ...baseResult, applied: true, persisted: true, would_update: true, action: 'update_threshold',
      ok: true, reason_code: null, idempotent: false };
  } catch (error) {
    if (inTransaction) { try { db.raw.exec('ROLLBACK'); } catch { /* already rolled back */ } }
    throw error;
  }
}

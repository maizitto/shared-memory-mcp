/**
 * Local opt-in application of verified cross-device signed key-revocation declarations (0.9.2 G2).
 * No Worker/public sync protocol change, no CLI provisioning, no anchor-store integration here:
 * the trusted anchor/authorization state is injected by a trusted local provider contract.
 * Decision (read-only verification) is separate from persistence (synchronous recheck + native threshold update).
 *
 * R4: no await, external callback, WebCrypto or third-party getter is executed while the SQLite write
 * transaction is held. Preparation and verification happen first on the caller's existing authorized native
 * handle (file and :memory: alike; nothing is reopened by path). Persistence uses one synchronous critical
 * section guarded by a SQLite fence (main.data_version, total_changes(), schema_version) and only plain
 * internal values; the caller's own transaction is detected and never joined, nested or rolled back.
 */
import { MemoryError, authorize, identifier, strict } from '../src/memory/ledger.mjs';
import { ATTESTATION_ALG, GENESIS_HASH, keyRevocationMode, verifyCollectionChain } from '../src/memory/attestation.mjs';
import {
  verifySignedRevocation, signedRevocationDigest, validateSignedRevocationDeclaration, canonicalSignedRevocationInput
} from '../src/memory/signed-revocation.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeInt = value => Number.isSafeInteger(value) && value >= 0;

function assertDatabase(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function'
    || !db.raw || typeof db.raw.prepare !== 'function' || typeof db.raw.exec !== 'function'
    || typeof db.raw.isTransaction !== 'boolean') fail('SIGNED_REVOCATION_UNSUPPORTED_DATABASE');
}

/** A transaction already open on the caller's handle is never joined, nested or rolled back. */
function assertNoCallerTransaction(raw) {
  if (raw.isTransaction === true) fail('SIGNED_REVOCATION_TRANSACTION_ACTIVE');
}

function scalarSync(raw, sql) {
  const row = raw.prepare(sql).get();
  if (!row) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
  const values = Object.values(row);
  if (values.length !== 1 || !Number.isSafeInteger(values[0])) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
  return values[0];
}

/** SQLite state fence on this exact handle: other connections' commits, own row changes and schema changes. */
function readFenceSync(raw) {
  return JSON.stringify([
    scalarSync(raw, 'PRAGMA main.data_version'),
    scalarSync(raw, 'SELECT total_changes() AS n'),
    scalarSync(raw, 'PRAGMA main.schema_version')
  ]);
}

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : (now ?? Date.now());
  if (!safeInt(value)) fail('SIGNED_REVOCATION_IMPORT_CLOCK_INVALID');
  return value;
}

/** Plain authorization view captured outside the lock; no caller object is frozen. */
function captureAuthorization(principal, collection, finalCheck = false) {
  try {
    if (typeof collection !== 'string' || !collection) fail('INVALID_IDENTIFIER');
    const [owner, col] = authorize(principal, collection, 'memory:approve');
    identifier(col);
    const key = JSON.stringify({
      owner_id: principal.owner_id,
      subject: principal.subject,
      grants: principal.grants === undefined ? null : principal.grants,
      scopes: principal.scopes === undefined ? null : principal.scopes,
      collections: principal.collections === undefined ? null : principal.collections
    });
    if (typeof key !== 'string') fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
    return { owner, collection: col, key };
  } catch (error) {
    if (finalCheck) fail('SIGNED_REVOCATION_STATE_CHANGED');
    throw error;
  }
}

function targetCollectionOption(options, declaration) {
  const collection = options.collection !== undefined ? options.collection
    : (isObj(declaration) ? declaration.collection_id : undefined);
  if (typeof collection !== 'string' || !collection) fail('INVALID_IDENTIFIER');
  return collection;
}

/** Explicit trusted-provider contract: only { anchors, authorized_revokers } full SHA-256 fingerprints. */
function normalizeTrust(trust) {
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

/** Provider callbacks are awaited only outside any import transaction; the context is a fresh plain object. */
async function loadTrustProvider(provider, context) {
  if (!provider) fail('SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED');
  let trust;
  try {
    if (typeof provider === 'function') trust = await provider({ ...context });
    else if (typeof provider.getTrustedRevocationState === 'function') trust = await provider.getTrustedRevocationState({ ...context });
    else if (typeof provider.getTrust === 'function') trust = await provider.getTrust({ ...context });
    else fail('SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED');
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED') throw error;
    fail('SIGNED_REVOCATION_TRUST_PROVIDER_FAILED');
  }
  return normalizeTrust(trust);
}

/**
 * Read all local state that chain verification and native revocation enforcement depend on, in one
 * short synchronous read transaction with no awaits. The caller must not have an active transaction.
 */
function readRawSnapshotSync(raw, owner, collection) {
  assertNoCallerTransaction(raw);
  const reads = [
    ['receiptRows', 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? ORDER BY committed_at_ms,request_id', [owner, collection]],
    ['receiptAtts', 'SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', [owner, collection]],
    ['versions', 'SELECT fact_id,version,operation,actor,recorded_at_ms,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? ORDER BY fact_id,version', [owner, collection]],
    ['facts', 'SELECT id,version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? ORDER BY id', [owner, collection]],
    ['keys', 'SELECT * FROM memory_attestation_keys WHERE owner_id=? ORDER BY key_id', [owner]],
    ['purges', 'SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? ORDER BY fact_id', [owner, collection]],
    ['purgeAtts', 'SELECT * FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', [owner, collection]],
    ['revocations', 'SELECT * FROM memory_attestation_key_revocations WHERE owner_id=? ORDER BY key_id', [owner]],
    ['thresholds', 'SELECT * FROM memory_attestation_revocation_thresholds WHERE owner_id=? ORDER BY key_id,collection_id', [owner]]
  ];
  let started = false;
  try {
    raw.exec('BEGIN');
    started = true;
    const out = {};
    for (const [key, sql, args] of reads) {
      try { out[key] = raw.prepare(sql).all(...args); }
      catch (error) {
        if (/no such table/i.test(String(error?.message ?? error))) fail('SIGNED_REVOCATION_UNSUPPORTED_DATABASE');
        throw error;
      }
    }
    raw.exec('COMMIT');
    started = false;
    return out;
  } catch (error) {
    if (started) { try { raw.exec('ROLLBACK'); } catch { /* own read transaction */ } }
    throw error;
  }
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

/**
 * Guard the existing LocalDb only during read-only chain verification: an asynchronous caller transaction
 * started during an await makes the next prepare/batch fail closed before touching it.
 */
function guardedReadDatabase(db, raw) {
  const guard = () => assertNoCallerTransaction(raw);
  const wrap = holder => ({
    bind(...args) { guard(); return wrap(holder.bind(...args)); },
    first() { guard(); return holder.first(); },
    all() { guard(); return holder.all(); },
    run() { guard(); return holder.run(); },
    // Used only by LocalDb.batch after its own guarded entry check: the active transaction is then ours.
    direct() { return holder.direct(); }
  });
  return {
    prepare(sql) { guard(); return wrap(db.prepare(sql)); },
    batch(statements) { guard(); return db.batch(statements); }
  };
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

/**
 * Preparation and verification outside any import transaction. The fence is captured before reading and
 * verified again before returning; no callback or WebCrypto runs under a write lock.
 */
async function evaluateInternal(db, { owner, collection, now, declaration, trustProvider, principal, auth0, targetCollection }) {
  const raw = db.raw;
  assertNoCallerTransaction(raw);
  const fence = readFenceSync(raw);
  const snapshot = readRawSnapshotSync(raw, owner, collection);
  let chain;
  try { chain = await verifyCollectionChain(guardedReadDatabase(db, raw), owner, collection); }
  catch (error) {
    if (error instanceof MemoryError) throw error;
    fail('SIGNED_REVOCATION_LOCAL_CHAIN_INVALID');
  }
  assertNoCallerTransaction(raw);
  if (!chain || chain.status === 'tampered') fail('SIGNED_REVOCATION_LOCAL_CHAIN_INVALID');
  const trust = await loadTrustProvider(trustProvider, { owner_id: owner, collection_id: collection, now });
  assertNoCallerTransaction(raw);
  const trustedState = buildTrustedState(snapshot, { owner, collection, now, trust });
  const decision = await verifySignedRevocation(declaration, trustedState);
  assertNoCallerTransaction(raw);
  const auth1 = captureAuthorization(principal, targetCollection, true);
  assertNoCallerTransaction(raw);
  if (auth1.owner !== auth0.owner || auth1.collection !== auth0.collection || auth1.key !== auth0.key) {
    fail('SIGNED_REVOCATION_STATE_CHANGED');
  }
  if (readFenceSync(raw) !== fence) fail('SIGNED_REVOCATION_STATE_CHANGED');
  const result = summarizeImport({ decision, declaration, trustedState, owner, collection });
  return {
    result, decision, trustedState, trust, trustKey: JSON.stringify(trust), fence,
    declaration
  };
}

/**
 * Read-only decision: verifies the declaration against trusted local provider state and the canonical local
 * chain prefix, and reports whether persistence would update the native threshold. Never writes.
 */
export async function evaluateSignedRevocationImport(db, principal, declaration, options = {}) {
  strict(options, ['collection', 'now', 'trustProvider'], []);
  assertDatabase(db);
  assertNoCallerTransaction(db.raw);
  const collectionOption = options.collection, nowOption = options.now, trustProvider = options.trustProvider;
  const targetCollection = targetCollectionOption({ collection: collectionOption }, declaration);
  const auth0 = captureAuthorization(principal, targetCollection, false);
  const now = resolveNow(nowOption);
  const { result } = await evaluateInternal(db, {
    owner: auth0.owner, collection: auth0.collection, now, declaration, trustProvider, principal, auth0, targetCollection
  });
  return { ...result, decision_only: true };
}

/**
 * Synchronous final check and persistence on the same already-authorized native SQLite handle (file or
 * :memory:). No await, external callback, WebCrypto or third-party getter runs inside BEGIN IMMEDIATE.
 * The SQLite fence replaces a full history scan under the lock; all preparation used the same handle and
 * the caller connection had no active transaction before this section.
 */
function commitPreparedSync(raw, plan) {
  assertNoCallerTransaction(raw);
  let started = false;
  try {
    raw.exec('BEGIN IMMEDIATE');
    started = true;
    if (readFenceSync(raw) !== plan.fence) fail('SIGNED_REVOCATION_STATE_CHANGED');
    // Final checks use only plain internal copies captured before this synchronous section.
    if (plan.grantKeyFinal !== plan.grantKeyInitial) fail('SIGNED_REVOCATION_STATE_CHANGED');
    if (plan.trustFinalKey !== plan.trustKey) fail('SIGNED_REVOCATION_STATE_CHANGED');
    if (JSON.stringify(normalizeTrust(plan.trustFinal)) !== plan.trustKey) fail('SIGNED_REVOCATION_STATE_CHANGED');
    if (!safeInt(plan.now)) fail('SIGNED_REVOCATION_IMPORT_CLOCK_INVALID');
    let checked;
    try {
      checked = validateSignedRevocationDeclaration(plan.declaration);
      if (canonicalSignedRevocationInput(plan.declaration) !== plan.canonicalInput) fail('SIGNED_REVOCATION_STATE_CHANGED');
    } catch (error) {
      if (error instanceof MemoryError && error.code === 'SIGNED_REVOCATION_STATE_CHANGED') throw error;
      fail('SIGNED_REVOCATION_STATE_CHANGED');
    }
    if (checked.owner_id !== plan.owner || checked.collection_id !== plan.collection
      || checked.revoked_key_id !== plan.revokedKeyId || checked.signer_key_id !== plan.signerKeyId) {
      fail('SIGNED_REVOCATION_STATE_CHANGED');
    }
    const effective = plan.effective;
    if (!effective || !Number.isSafeInteger(effective.cutoff_seq) || !HEX64.test(String(effective.cutoff_hash ?? ''))) {
      fail('SIGNED_REVOCATION_STATE_CHANGED');
    }
    if (typeof plan.digest !== 'string' || !HEX64.test(plan.digest)) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
    const summaryNow = summarizeImport({
      decision: plan.decision, declaration: plan.declaration, trustedState: plan.trustedState,
      owner: plan.owner, collection: plan.collection
    });
    if (!summaryNow.would_update || summaryNow.reason_code !== null || summaryNow.ok !== true
      || summaryNow.effective?.cutoff_seq !== effective.cutoff_seq
      || summaryNow.effective?.cutoff_hash !== effective.cutoff_hash) {
      fail('SIGNED_REVOCATION_STATE_CHANGED');
    }
    // Monotonic conditional update: only a strictly lower cutoff_seq (stricter) can be written for this
    // owner/key/collection row. No key row, revocation row, other collection or other key is touched.
    const updated = raw.prepare(`UPDATE memory_attestation_revocation_thresholds
      SET cutoff_seq=?, cutoff_hash=?
      WHERE owner_id=? AND key_id=? AND collection_id=? AND cutoff_seq>?`).run(
      effective.cutoff_seq, effective.cutoff_hash, plan.owner, plan.revokedKeyId, plan.collection, effective.cutoff_seq);
    if (Number(updated?.changes ?? 0) !== 1) fail('SIGNED_REVOCATION_STATE_CHANGED');
    raw.exec(`CREATE TABLE IF NOT EXISTS memory_signed_revocation_import_audit (
      declaration_digest TEXT PRIMARY KEY CHECK(length(declaration_digest)=64),
      owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, revoked_key_id TEXT NOT NULL,
      signer_key_id TEXT NOT NULL, cutoff_seq INTEGER NOT NULL, cutoff_hash TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    )`);
    const inserted = raw.prepare(`INSERT INTO memory_signed_revocation_import_audit
      (declaration_digest,owner_id,collection_id,revoked_key_id,signer_key_id,cutoff_seq,cutoff_hash,applied_at_ms)
      VALUES(?,?,?,?,?,?,?,?)`).run(plan.digest, plan.owner, plan.collection, plan.revokedKeyId,
      plan.signerKeyId, effective.cutoff_seq, effective.cutoff_hash, plan.now);
    if (Number(inserted?.changes ?? 0) !== 1) fail('SIGNED_REVOCATION_STATE_CHANGED');
    raw.exec('COMMIT');
    started = false;
  } catch (error) {
    if (started) { try { raw.exec('ROLLBACK'); } catch { /* own transaction already rolled back */ } }
    throw error;
  }
}

/**
 * Apply an authorized declaration with native-state persistence when safely representable:
 * only an already sequence-revoked key with a threshold for this collection can be tightened (lower cutoff_seq).
 * Legacy-time, per-collection-unrepresentable/none, self-revocation, conflicts, unreconciled or rejected
 * declarations write nothing.
 *
 * Uses the caller's existing authorized SQLite handle synchronously in the final critical section: no
 * connection is reopened by path, no transaction is nested and no caller transaction is rolled back.
 * Preparation/verification and provider calls happen first; inside BEGIN IMMEDIATE only the SQLite fence,
 * plain snapshots of grant/trust/validity captured outside the lock, and atomic UPDATE + audit execute.
 */
export async function applySignedRevocationImport(db, principal, declaration, options = {}) {
  strict(options, ['collection', 'now', 'trustProvider'], []);
  assertDatabase(db);
  assertNoCallerTransaction(db.raw);
  let declarationSnapshot;
  try { declarationSnapshot = structuredClone(declaration); } catch { fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID'); }
  const collectionOption = options.collection, nowOption = options.now, trustProvider = options.trustProvider;
  const targetCollection = targetCollectionOption({ collection: collectionOption }, declarationSnapshot);
  const auth0 = captureAuthorization(principal, targetCollection, false);
  const now = resolveNow(nowOption);
  const evaluation = await evaluateInternal(db, {
    owner: auth0.owner, collection: auth0.collection, now, declaration: declarationSnapshot,
    trustProvider, principal, auth0, targetCollection
  });
  const baseResult = { ...evaluation.result, decision_only: false };
  if (!evaluation.result.would_update) return baseResult;
  const declarationDigest = await signedRevocationDigest(declarationSnapshot);
  assertNoCallerTransaction(db.raw);
  if (typeof declarationDigest !== 'string' || !HEX64.test(declarationDigest)) fail('SIGNED_REVOCATION_LOCAL_STATE_INVALID');
  // Resample trust and current principal outside any transaction, then enter the sync section with no await.
  const trustFinal = await loadTrustProvider(trustProvider, { owner_id: auth0.owner, collection_id: auth0.collection, now });
  assertNoCallerTransaction(db.raw);
  const trustFinalKey = JSON.stringify(trustFinal);
  if (trustFinalKey !== evaluation.trustKey) fail('SIGNED_REVOCATION_STATE_CHANGED');
  const authFinal = captureAuthorization(principal, targetCollection, true);
  assertNoCallerTransaction(db.raw);
  if (authFinal.owner !== auth0.owner || authFinal.collection !== auth0.collection || authFinal.key !== auth0.key) {
    fail('SIGNED_REVOCATION_STATE_CHANGED');
  }
  let canonicalInput;
  try { canonicalInput = canonicalSignedRevocationInput(declarationSnapshot); }
  catch { fail('SIGNED_REVOCATION_STATE_CHANGED'); }
  const effective = evaluation.result.effective;
  if (!effective || !Number.isSafeInteger(effective.cutoff_seq) || !HEX64.test(String(effective.cutoff_hash ?? ''))) {
    fail('SIGNED_REVOCATION_STATE_CHANGED');
  }
  commitPreparedSync(db.raw, {
    owner: auth0.owner, collection: auth0.collection, now,
    declaration: declarationSnapshot, canonicalInput,
    decision: evaluation.decision, trustedState: evaluation.trustedState,
    effective, revokedKeyId: evaluation.result.revoked_key_id, signerKeyId: evaluation.result.signer_key_id,
    digest: declarationDigest, fence: evaluation.fence,
    trustKey: evaluation.trustKey, trustFinalKey, trustFinal,
    grantKeyInitial: auth0.key, grantKeyFinal: authFinal.key
  });
  return { ...baseResult, applied: true, persisted: true, would_update: true, action: 'update_threshold',
    ok: true, reason_code: null, idempotent: false };
}

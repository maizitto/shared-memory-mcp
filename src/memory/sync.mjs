/**
 * Signed receipt sync protocol (Worker-safe, WebCrypto only).
 * Exports a hash-chained delta of signed receipts and applies a verified delta without ever trusting the sender:
 * every signature, hash-chain link and payload digest is verified before a single row is written.
 * Divergent writes on the same fact are never silently overwritten: they become pending proposals for the owner.
 */
import { MemoryError, authorize, identifier, hash, strict } from './ledger.mjs';
import { GENESIS_HASH, ATTESTATION_ALG, receiptEnvelope, purgeEnvelope, computeChainHash, computePurgeChainHash, verifyEnvelope, keyUsableForAttestation, keyRevocationState } from './attestation.mjs';

export const SYNC_BUNDLE_FORMAT = 'shared-memory-signed-delta-v1';
export const SYNC_ENTRY_KINDS = ['receipt', 'purge'];

const fail = code => { throw new MemoryError(code); };
const HEX64 = /^[0-9a-f]{64}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const noPurgeTable = error => { if (String(error).includes('no such table')) return { results: [] }; throw error; };
const payloadDigest = (owner, payloadJson) => hash(JSON.stringify({ owner_id: owner, ...JSON.parse(payloadJson) }));

/** chain_hash of the attestation (receipt or purge) at `seq`, from the unified chain. */
async function chainHashAt(db, owner, collection, seq) {
  const q = table => db.prepare(`SELECT chain_hash FROM ${table} WHERE owner_id=? AND collection_id=? AND seq=?`).bind(owner, collection, seq).first();
  return (await q('memory_receipt_attestations'))
    ?? (await q('memory_purge_attestations').catch(error => { if (String(error).includes('no such table')) return null; throw error; }));
}
/** The local attestation occupying `seq`, if any: { kind, chain_hash, request_id | fact_id }. */
async function localAttestationAt(db, owner, collection, seq) {
  const r = await db.prepare('SELECT chain_hash,request_id FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND seq=?').bind(owner, collection, seq).first();
  if (r) return { kind: 'receipt', ...r };
  const p = await db.prepare('SELECT chain_hash,fact_id FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND seq=?').bind(owner, collection, seq).first()
    .catch(error => { if (String(error).includes('no such table')) return null; throw error; });
  return p ? { kind: 'purge', ...p } : null;
}

/** Export the unified attestation chain (signed receipts and signed purge events) of one collection after `since_seq`, in seq order. */
export async function exportSignedDelta(db, principal, args = {}) {
  strict(args, ['collection', 'since_seq', 'limit'], ['collection']);
  const sinceSeq = args.since_seq ?? 0;
  const limit = args.limit ?? 100;
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) fail('INVALID_ARGUMENTS');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID_ARGUMENTS');
  const [owner, collection] = authorize(principal, args.collection, 'memory:read');

  const receiptRows = (await db.prepare(`SELECT a.seq AS seq, a.prev_hash AS prev_hash, a.chain_hash AS chain_hash,
    a.key_id AS key_id, a.alg AS att_alg, a.signature_b64 AS signature_b64, a.signed_at_ms AS signed_at_ms,
    r.request_id AS request_id, r.digest AS digest, r.proposal_id AS proposal_id, r.approval_id AS approval_id,
    r.fact_id AS fact_id, r.operation AS operation, r.version AS version, r.actor AS actor, r.committed_at_ms AS committed_at_ms,
    v.operation AS v_operation, v.payload_json AS payload_json, v.actor AS v_actor, v.recorded_at_ms AS recorded_at_ms,
    k.alg AS key_alg, k.public_key_jwk AS public_key_jwk, k.label AS key_label,
    k.created_at_ms AS key_created_at_ms, k.revoked_at_ms AS key_revoked_at_ms,
    kr.seq_revocation AS key_seq_revocation, kr.revoked_at_ms AS key_revocation_at_ms,
    kt.cutoff_seq AS key_cutoff_seq, kt.cutoff_hash AS key_cutoff_hash
    FROM memory_receipt_attestations a
    JOIN memory_receipts r ON r.owner_id=a.owner_id AND r.collection_id=a.collection_id AND r.request_id=a.request_id
    LEFT JOIN memory_versions v ON v.owner_id=a.owner_id AND v.collection_id=a.collection_id
      AND v.fact_id=r.fact_id AND v.version=r.version
    LEFT JOIN memory_attestation_keys k ON k.owner_id=a.owner_id AND k.key_id=a.key_id
    LEFT JOIN memory_attestation_key_revocations kr ON kr.owner_id=a.owner_id AND kr.key_id=a.key_id
    LEFT JOIN memory_attestation_revocation_thresholds kt ON kt.owner_id=a.owner_id AND kt.key_id=a.key_id AND kt.collection_id=a.collection_id
    WHERE a.owner_id=? AND a.collection_id=? AND a.seq>?
    ORDER BY a.seq ASC LIMIT ?`).bind(owner, collection, sinceSeq, limit + 1).all()).results ?? [];
  const purgeRows = (await db.prepare(`SELECT a.seq AS seq, a.prev_hash AS prev_hash, a.chain_hash AS chain_hash,
    a.key_id AS key_id, a.alg AS att_alg, a.signature_b64 AS signature_b64, a.signed_at_ms AS signed_at_ms,
    a.fact_id AS fact_id, a.last_version AS last_version, a.purged_by AS purged_by, a.purged_at_ms AS purged_at_ms,
    k.alg AS key_alg, k.public_key_jwk AS public_key_jwk, k.label AS key_label,
    k.created_at_ms AS key_created_at_ms, k.revoked_at_ms AS key_revoked_at_ms,
    kr.seq_revocation AS key_seq_revocation, kr.revoked_at_ms AS key_revocation_at_ms,
    kt.cutoff_seq AS key_cutoff_seq, kt.cutoff_hash AS key_cutoff_hash
    FROM memory_purge_attestations a
    LEFT JOIN memory_attestation_keys k ON k.owner_id=a.owner_id AND k.key_id=a.key_id
    LEFT JOIN memory_attestation_key_revocations kr ON kr.owner_id=a.owner_id AND kr.key_id=a.key_id
    LEFT JOIN memory_attestation_revocation_thresholds kt ON kt.owner_id=a.owner_id AND kt.key_id=a.key_id AND kt.collection_id=a.collection_id
    WHERE a.owner_id=? AND a.collection_id=? AND a.seq>?
    ORDER BY a.seq ASC LIMIT ?`).bind(owner, collection, sinceSeq, limit + 1).all()
    .catch(error => { if (String(error).includes('no such table')) return { results: [] }; throw error; })).results ?? [];

  const rows = [...receiptRows.map(r => ({ ...r, kind: 'receipt' })), ...purgeRows.map(r => ({ ...r, kind: 'purge' }))].sort((x, y) => x.seq - y.seq);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const keys = new Map();
  const entries = [];
  for (const row of page) {
    const attestation = {
      owner_id: owner, collection_id: collection, seq: row.seq,
      prev_hash: row.prev_hash, chain_hash: row.chain_hash, key_id: row.key_id, alg: row.att_alg,
      signature_b64: row.signature_b64, signed_at_ms: row.signed_at_ms,
    };
    if (row.kind === 'purge') {
      attestation.fact_id = row.fact_id;
      entries.push({
        kind: 'purge', seq: row.seq, prev_hash: row.prev_hash, chain_hash: row.chain_hash,
        purge: { owner_id: owner, collection_id: collection, fact_id: row.fact_id, last_version: row.last_version, purged_by: row.purged_by, purged_at_ms: row.purged_at_ms },
        version_row: null, attestation, purged: true,
      });
    } else {
      const purged = row.digest === 'purged';
      if (!purged && row.payload_json == null) fail('SYNC_CORRUPT_LEDGER');
      const receipt = {
        owner_id: owner, collection_id: collection, request_id: row.request_id, digest: row.digest,
        proposal_id: row.proposal_id, approval_id: row.approval_id, fact_id: row.fact_id,
        operation: row.operation, version: row.version, actor: purged ? 'purged' : row.actor, committed_at_ms: row.committed_at_ms,
      }; // N3: a redacted receipt keeps no verifiable actor, so none is attributed
      let purgeProof = null;
      if (purged) {
        // N1: ship the signed purge event with the redacted receipt, so a page never depends on a later page to be authentic.
        const pa = await db.prepare(`SELECT last_version,purged_by,purged_at_ms,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms
          FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?`).bind(owner, collection, row.fact_id).first()
          .catch(error => { if (String(error).includes('no such table')) return null; throw error; });
        if (pa) purgeProof = {
          purge: { owner_id: owner, collection_id: collection, fact_id: row.fact_id, last_version: pa.last_version, purged_by: pa.purged_by, purged_at_ms: pa.purged_at_ms },
          attestation: { seq: pa.seq, prev_hash: pa.prev_hash, chain_hash: pa.chain_hash, key_id: pa.key_id, alg: pa.alg, signature_b64: pa.signature_b64, signed_at_ms: pa.signed_at_ms },
        };
      }
      const versionRow = purged ? null : {
        fact_id: row.fact_id, version: row.version, operation: row.v_operation,
        payload_json: row.payload_json, actor: row.v_actor, recorded_at_ms: row.recorded_at_ms,
      };
      attestation.request_id = row.request_id;
      entries.push({ kind: 'receipt', seq: row.seq, prev_hash: row.prev_hash, chain_hash: row.chain_hash, receipt, version_row: versionRow, attestation, purged,
        ...(purgeProof && { purge_proof: purgeProof }) });
    }
    if (!keys.has(row.key_id)) {
      let publicJwk = null;
      if (typeof row.public_key_jwk === 'string') { try { publicJwk = JSON.parse(row.public_key_jwk); } catch { publicJwk = null; } }
      keys.set(row.key_id, {
        key_id: row.key_id, alg: row.key_alg ?? row.att_alg, public_jwk: publicJwk,
        label: row.key_label ?? null, created_at_ms: row.key_created_at_ms ?? null, revoked_at_ms: row.key_revoked_at_ms ?? null,
        seq_revocation: row.key_seq_revocation === 1 ? 1 : 0,
        revocation_at_ms: row.key_revocation_at_ms ?? row.key_revoked_at_ms ?? null,
        ...(row.key_cutoff_seq !== null && row.key_cutoff_seq !== undefined
          ? { threshold: { collection_id: collection, cutoff_seq: row.key_cutoff_seq, cutoff_hash: row.key_cutoff_hash } } : {})
      });
    }
  }

  const lastSeq = entries.length ? entries[entries.length - 1].seq : sinceSeq;
  let tipHash = entries.length ? entries[entries.length - 1].chain_hash : GENESIS_HASH;
  if (!entries.length && sinceSeq > 0) tipHash = (await chainHashAt(db, owner, collection, sinceSeq))?.chain_hash ?? GENESIS_HASH;

  return {
    format: SYNC_BUNDLE_FORMAT,
    owner_id: owner,
    collection,
    since_seq: sinceSeq,
    last_seq: lastSeq,
    tip_hash: tipHash,
    has_more: hasMore,
    keys: [...keys.values()],
    entries,
  };
}

function syntheticPurgedPayload(owner, collection, receipt) {
  return JSON.stringify({
    collection, request_id: receipt.request_id, fact_id: receipt.fact_id,
    operation: receipt.operation, expected_version: receipt.version - 1, purged: true,
  });
}

function applyStatements(db, owner, collection, receipt, attestation, payloadJson, digest, principalSubject, now, expiresAt) {
  // Reuse the source proposal/approval IDs so the receipt fields (and therefore its chain hash) stay identical.
  const proposalId = receipt.proposal_id;
  const approvalId = receipt.approval_id;
  const creator = typeof receipt.actor === 'string' && receipt.actor ? receipt.actor : 'sync';
  return [
    db.prepare(`INSERT INTO memory_proposals(id,owner_id,collection_id,request_id,digest,payload_json,fact_id,operation,expected_version,creator,created_at_ms,expires_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(proposalId, owner, collection, receipt.request_id, digest, payloadJson, receipt.fact_id, receipt.operation, receipt.version - 1, creator, now, expiresAt),
    db.prepare(`INSERT INTO memory_approvals(id,proposal_id,owner_id,collection_id,digest,approved_by,approved_at_ms,expires_at_ms)
      VALUES(?,?,?,?,?,?,?,?)`)
      .bind(approvalId, proposalId, owner, collection, digest, principalSubject, now, expiresAt),
    db.prepare(`INSERT INTO memory_receipts(owner_id,collection_id,request_id,digest,proposal_id,approval_id,fact_id,operation,version,actor,committed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(owner, collection, receipt.request_id, digest, proposalId, approvalId, receipt.fact_id, receipt.operation, receipt.version, receipt.actor, receipt.committed_at_ms),
    db.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .bind(owner, collection, receipt.request_id, attestation.seq, attestation.prev_hash, attestation.chain_hash, attestation.key_id, attestation.alg, attestation.signature_b64, attestation.signed_at_ms),
  ];
}

const RECEIPT_COMPARE = ['proposal_id', 'approval_id', 'fact_id', 'operation', 'version', 'actor', 'committed_at_ms'];
/** Obscure every trace of a purged fact's text and register the tombstone. All statements run in one batch. */
function purgeStatements(db, owner, collection, purge, attestation, now) {
  const where = 'owner_id=? AND collection_id=? AND fact_id=?', keys = [owner, collection, purge.fact_id];
  return [
    db.prepare(`INSERT INTO memory_purges(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms)
      VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,collection_id,fact_id) DO NOTHING`)
      .bind(owner, collection, purge.fact_id, purge.last_version, purge.purged_by, purge.purged_at_ms),
    db.prepare(`DELETE FROM memory_versions WHERE ${where}`).bind(...keys),
    db.prepare(`UPDATE memory_facts SET deleted=1,indexed_version=0,indexed_fingerprint=NULL,updated_at_ms=?
      WHERE owner_id=? AND collection_id=? AND id=?`).bind(now, owner, collection, purge.fact_id),
    db.prepare(`UPDATE memory_approvals SET digest='purged',expires_at_ms=0
      WHERE owner_id=? AND collection_id=? AND proposal_id IN
      (SELECT id FROM memory_proposals WHERE ${where})`).bind(owner, collection, ...keys),
    db.prepare(`UPDATE memory_proposals SET digest='purged',expires_at_ms=0,
      payload_json=json_object('collection',collection_id,'request_id',request_id,'fact_id',fact_id,
        'operation',operation,'expected_version',expected_version,'purged',json('true'))
      WHERE ${where}`).bind(...keys),
    db.prepare(`UPDATE memory_receipts SET digest='purged',actor='purged' WHERE ${where}`).bind(...keys),
    db.prepare(`DELETE FROM memory_index_jobs WHERE ${where}`).bind(...keys),
    db.prepare(`INSERT INTO memory_index_jobs(owner_id,collection_id,fact_id,version,operation) VALUES(?,?,?,?,'purge')`)
      .bind(owner, collection, purge.fact_id, purge.last_version),
    db.prepare(`INSERT INTO memory_purge_attestations(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, purge.fact_id, purge.last_version, purge.purged_by, purge.purged_at_ms,
      attestation.seq, attestation.prev_hash, attestation.chain_hash, attestation.key_id, attestation.alg, attestation.signature_b64, attestation.signed_at_ms),
  ];
}

/**
 * Verify every entry of a signed delta, then apply it in seq order.
 * A tampered bundle fails before any write. Divergences become pending owner proposals and stop the page at that seq.
 * Receipts never delete anything: only a signed `purge` event (needs memory:purge) removes a fact's text.
 */
export async function applySignedDelta(db, principal, bundle, options = {}) {
  strict(options, ['trustRegisteredKeysOnly', 'now', 'proposalTtlMs'], []);
  const trustRegisteredKeysOnly = options.trustRegisteredKeysOnly ?? true;
  const now = options.now ?? Date.now();
  const proposalTtlMs = options.proposalTtlMs ?? 86400000;
  if (typeof trustRegisteredKeysOnly !== 'boolean') fail('INVALID_ARGUMENTS');
  if (!Number.isSafeInteger(now) || now < 0) fail('INVALID_ARGUMENTS');
  if (!Number.isSafeInteger(proposalTtlMs) || proposalTtlMs <= 0) fail('INVALID_ARGUMENTS');

  if (!isObject(bundle) || bundle.format !== SYNC_BUNDLE_FORMAT) fail('SYNC_TAMPERED');
  if (typeof bundle.collection !== 'string') fail('SYNC_TAMPERED');
  const [owner, collection] = authorize(principal, bundle.collection, 'memory:approve');
  if (bundle.owner_id !== owner) fail('SYNC_TAMPERED');
  if (!Number.isSafeInteger(bundle.since_seq) || bundle.since_seq < 0) fail('SYNC_TAMPERED');
  if (!Array.isArray(bundle.entries)) fail('SYNC_TAMPERED');
  if (bundle.last_seq !== undefined) {
    if (!Number.isSafeInteger(bundle.last_seq) || bundle.last_seq < bundle.since_seq) fail('SYNC_TAMPERED');
    if (bundle.entries.length === 0) {
      if (bundle.last_seq !== bundle.since_seq || bundle.has_more === true) fail('SYNC_TAMPERED');
    } else {
      const last = bundle.entries[bundle.entries.length - 1];
      const lastSeq = isObject(last?.attestation) ? last.attestation.seq ?? last?.seq : last?.seq;
      if (bundle.last_seq !== lastSeq) fail('SYNC_TAMPERED');
    }
  }
  if (bundle.keys !== undefined && !Array.isArray(bundle.keys)) fail('SYNC_TAMPERED');

  const bundleKeys = new Map();
  for (const key of bundle.keys ?? []) {
    if (!isObject(key) || typeof key.key_id !== 'string') fail('SYNC_TAMPERED');
    bundleKeys.set(key.key_id, key);
  }

  // ---- Phase 1: verify every entry before writing anything ----
  const entries = bundle.entries;
  // M04: the page must start exactly after the cursor the caller said it was at.
  if (entries.length) {
    const firstSeq = isObject(entries[0]?.attestation) ? entries[0].attestation.seq ?? entries[0].seq : entries[0]?.seq;
    if (firstSeq !== bundle.since_seq + 1) fail('SYNC_TAMPERED');
  }
  let expectedPrev = null;
  if (entries.length) {
    const firstSeq = bundle.since_seq + 1;
    if (firstSeq === 1) expectedPrev = GENESIS_HASH;
    else {
      const prevRow = await chainHashAt(db, owner, collection, firstSeq - 1);
      if (!prevRow) fail('SYNC_TAMPERED');
      expectedPrev = prevRow.chain_hash;
    }
  }

  const verified = [];
  const importedKeys = new Map();
  const purgeFactsInBundle = new Set();
  let previousSeq = null, purgeAuthorized = false;
  for (const entry of entries) {
    if (!isObject(entry)) fail('SYNC_TAMPERED');
    const kind = entry.kind ?? 'receipt';
    if (!SYNC_ENTRY_KINDS.includes(kind)) fail('SYNC_TAMPERED');
    const { receipt, attestation, version_row: versionRowRaw, purge } = entry;
    if (!isObject(attestation)) fail('SYNC_TAMPERED');
    if (kind === 'receipt' ? !isObject(receipt) || purge !== undefined : !isObject(purge) || receipt !== undefined) fail('SYNC_TAMPERED');

    const seq = attestation.seq ?? entry.seq;
    if (!Number.isSafeInteger(seq) || seq < 1) fail('SYNC_TAMPERED');
    if (entry.seq !== undefined && entry.seq !== seq) fail('SYNC_TAMPERED');
    if (previousSeq !== null && seq !== previousSeq + 1) fail('SYNC_TAMPERED');
    if (entry.prev_hash !== undefined && entry.prev_hash !== attestation.prev_hash) fail('SYNC_TAMPERED');
    if (entry.chain_hash !== undefined && entry.chain_hash !== attestation.chain_hash) fail('SYNC_TAMPERED');
    if (attestation.owner_id !== undefined && attestation.owner_id !== owner) fail('SYNC_TAMPERED');
    if (attestation.collection_id !== undefined && attestation.collection_id !== collection) fail('SYNC_TAMPERED');
    if (typeof attestation.key_id !== 'string' || !attestation.key_id) fail('SYNC_TAMPERED');
    if (typeof attestation.signature_b64 !== 'string' || !attestation.signature_b64) fail('SYNC_TAMPERED');
    if (typeof attestation.prev_hash !== 'string' || !HEX64.test(attestation.prev_hash)) fail('SYNC_TAMPERED');
    if (typeof attestation.chain_hash !== 'string' || !HEX64.test(attestation.chain_hash)) fail('SYNC_TAMPERED');
    if (!Number.isSafeInteger(attestation.signed_at_ms) || attestation.signed_at_ms < 0) fail('SYNC_TAMPERED');
    if (attestation.alg !== ATTESTATION_ALG) fail('SYNC_TAMPERED');
    // Hash-chain continuity.
    if (attestation.prev_hash !== expectedPrev) fail('SYNC_TAMPERED');

    let redacted = false;
    if (kind === 'receipt') {
      if (receipt.owner_id !== undefined && receipt.owner_id !== owner) fail('SYNC_TAMPERED');
      if (receipt.collection_id !== undefined && receipt.collection_id !== collection) fail('SYNC_TAMPERED');
      if (attestation.request_id !== undefined && attestation.request_id !== receipt.request_id) fail('SYNC_TAMPERED');
      if (typeof receipt.request_id !== 'string' || typeof receipt.fact_id !== 'string') fail('SYNC_TAMPERED');
      if (typeof receipt.proposal_id !== 'string' || !receipt.proposal_id || typeof receipt.approval_id !== 'string' || !receipt.approval_id) fail('SYNC_TAMPERED');
      try { identifier(receipt.request_id); identifier(receipt.fact_id); } catch { fail('SYNC_TAMPERED'); }
      if (!['put', 'delete'].includes(receipt.operation)) fail('SYNC_TAMPERED');
      if (!Number.isSafeInteger(receipt.version) || receipt.version < 1) fail('SYNC_TAMPERED');
      if (typeof receipt.actor !== 'string' || !receipt.actor) fail('SYNC_TAMPERED');
      if (!Number.isSafeInteger(receipt.committed_at_ms) || receipt.committed_at_ms < 0) fail('SYNC_TAMPERED');
      if (typeof receipt.digest !== 'string') fail('SYNC_TAMPERED');
      redacted = entry.purged === true || receipt.digest === 'purged';
      if (redacted) {
        if (receipt.digest !== 'purged') fail('SYNC_TAMPERED');
        if (receipt.actor !== 'purged') fail('SYNC_TAMPERED'); // N3: opaque, never an attributable actor
        if (versionRowRaw !== null && versionRowRaw !== undefined) fail('SYNC_TAMPERED'); // never accept payload for a purged fact
      } else {
        if (!HEX64.test(receipt.digest)) fail('SYNC_TAMPERED');
        if (await computeChainHash(receipt, attestation.prev_hash) !== attestation.chain_hash) fail('SYNC_TAMPERED');
      }
    } else {
      if (purge.owner_id !== owner || purge.collection_id !== collection) fail('SYNC_TAMPERED');
      if (versionRowRaw !== null && versionRowRaw !== undefined) fail('SYNC_TAMPERED');
      try { identifier(purge.fact_id); } catch { fail('SYNC_TAMPERED'); }
      if (attestation.fact_id !== undefined && attestation.fact_id !== purge.fact_id) fail('SYNC_TAMPERED');
      if (!Number.isSafeInteger(purge.last_version) || purge.last_version < 1) fail('SYNC_TAMPERED');
      if (typeof purge.purged_by !== 'string' || !purge.purged_by) fail('SYNC_TAMPERED');
      if (!Number.isSafeInteger(purge.purged_at_ms) || purge.purged_at_ms < 0) fail('SYNC_TAMPERED');
      // C1: a destructive event needs the purge capability on the receiving side, not just approve.
      if (!purgeAuthorized) { authorize(principal, collection, 'memory:purge'); purgeAuthorized = true; }
      if (await computePurgeChainHash(purge, attestation.prev_hash) !== attestation.chain_hash) fail('SYNC_TAMPERED');
    }

    // Signature against the owner key already registered locally (or bundled when explicitly trusted).
    const keyRow = await db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?')
      .bind(owner, attestation.key_id).first();
    const bundled = bundleKeys.get(attestation.key_id);
    const localRevocation = await keyRevocationState(db, owner, attestation.key_id, collection);
    let publicJwk;
    if (keyRow) {
      if (keyRow.alg !== ATTESTATION_ALG) fail('SYNC_TAMPERED');
      try { publicJwk = JSON.parse(keyRow.public_key_jwk); } catch { fail('SYNC_TAMPERED'); }
    } else {
      if (trustRegisteredKeysOnly) fail('SYNC_UNTRUSTED_KEY');
      if (!bundled || !isObject(bundled.public_jwk)) fail('SYNC_UNTRUSTED_KEY');
      publicJwk = bundled.public_jwk;
      importedKeys.set(attestation.key_id, bundled);
    }
    // D2(a): unsigned bundle key metadata may only restrict, never relax or replace local constraints.
    // The conjunction applies local owner state and any bundle-declared revocation independently.
    const att = { seq, chain_hash: attestation.chain_hash, signed_at_ms: attestation.signed_at_ms };
    const localMeta = { revoked_at_ms: keyRow ? keyRow.revoked_at_ms : null };
    const localOk = keyUsableForAttestation(localMeta, localRevocation.revocation, localRevocation.threshold, att);
    const bundledRevocation = bundled?.seq_revocation === 1
      ? { seq_revocation: 1, revoked_at_ms: bundled.revocation_at_ms ?? bundled.revoked_at_ms ?? null } : null;
    const bundledMeta = { revoked_at_ms: bundled?.revoked_at_ms ?? null };
    const bundledOk = keyUsableForAttestation(bundledMeta, bundledRevocation, bundled?.threshold ?? null, att);
    if (!localOk || !bundledOk) fail('KEY_REVOKED');
    // No creation-time lower bound here: created_at_ms is each node's own registration time, not the time the key was made.
    // The bound is enforced where the signing happens (attachReceiptAttestation / attachPurgeAttestation).
    const envelope = kind === 'receipt'
      ? receiptEnvelope({ ...attestation, seq }, { ...receipt, owner_id: owner, collection_id: collection })
      : purgeEnvelope({ ...attestation, seq });
    if (!await verifyEnvelope(publicJwk, envelope, attestation.signature_b64)) fail('SYNC_TAMPERED');

    // Payload digest binding (non-redacted receipts only).
    let versionRow = null;
    if (kind === 'receipt' && !redacted) {
      if (!isObject(versionRowRaw) || typeof versionRowRaw.payload_json !== 'string') fail('SYNC_TAMPERED');
      if (versionRowRaw.fact_id !== undefined && versionRowRaw.fact_id !== receipt.fact_id) fail('SYNC_TAMPERED');
      if (versionRowRaw.version !== undefined && versionRowRaw.version !== receipt.version) fail('SYNC_TAMPERED');
      if (versionRowRaw.operation !== undefined && versionRowRaw.operation !== receipt.operation) fail('SYNC_TAMPERED');
      let computedDigest;
      try { computedDigest = await payloadDigest(owner, versionRowRaw.payload_json); } catch { fail('SYNC_TAMPERED'); }
      if (computedDigest !== receipt.digest) fail('SYNC_TAMPERED');
      versionRow = { fact_id: receipt.fact_id, version: receipt.version, operation: receipt.operation, payload_json: versionRowRaw.payload_json };
    }
    if (kind === 'purge') purgeFactsInBundle.add(purge.fact_id);

    verified.push({ seq, kind, receipt, purge, attestation, versionRow, redacted, purgeProof: entry.purge_proof });
    expectedPrev = attestation.chain_hash;
    previousSeq = seq;
  }

  // C1/N1: a redacted receipt is only a stand-in for history that a *signed purge* removes. It needs one of:
  // (a) a purge event in this page, (b) a purge attestation already local, (c) an embedded purge_proof that verifies.
  const verifyPurgeProof = async (item) => {
    const proof = item.purgeProof;
    if (!isObject(proof) || !isObject(proof.purge) || !isObject(proof.attestation)) return false;
    const { purge: pg, attestation: pa } = proof;
    if (pg.owner_id !== owner || pg.collection_id !== collection || pg.fact_id !== item.receipt.fact_id) return false;
    if (!Number.isSafeInteger(pg.last_version) || pg.last_version < item.receipt.version) return false;
    if (typeof pg.purged_by !== 'string' || !pg.purged_by || !Number.isSafeInteger(pg.purged_at_ms) || pg.purged_at_ms < 0) return false;
    if (!Number.isSafeInteger(pa.seq) || pa.seq < 1 || pa.alg !== ATTESTATION_ALG || typeof pa.key_id !== 'string' || !pa.key_id) return false;
    if (typeof pa.prev_hash !== 'string' || !HEX64.test(pa.prev_hash) || typeof pa.chain_hash !== 'string' || !HEX64.test(pa.chain_hash)) return false;
    if (typeof pa.signature_b64 !== 'string' || !pa.signature_b64 || !Number.isSafeInteger(pa.signed_at_ms) || pa.signed_at_ms < 0) return false;
    try { authorize(principal, collection, 'memory:purge'); } catch { return false; }
    if (await computePurgeChainHash(pg, pa.prev_hash) !== pa.chain_hash) return false;
    const row = await db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, pa.key_id).first();
    const bundled = bundleKeys.get(pa.key_id);
    const localRevocation = await keyRevocationState(db, owner, pa.key_id, collection);
    let jwk = null;
    if (row) { if (row.alg !== ATTESTATION_ALG) return false; try { jwk = JSON.parse(row.public_key_jwk); } catch { return false; } }
    else {
      if (trustRegisteredKeysOnly || !bundled || !isObject(bundled.public_jwk)) return false;
      jwk = bundled.public_jwk;
    }
    // D2(a): conjunction of local constraints and bundle restrictions for purge proofs too.
    const localMeta = { revoked_at_ms: row ? row.revoked_at_ms : null };
    const localOk = keyUsableForAttestation(localMeta, localRevocation.revocation, localRevocation.threshold, pa);
    const bundledRevocation = bundled?.seq_revocation === 1
      ? { seq_revocation: 1, revoked_at_ms: bundled.revocation_at_ms ?? bundled.revoked_at_ms ?? null } : null;
    const bundledMeta = { revoked_at_ms: bundled?.revoked_at_ms ?? null };
    const bundledOk = keyUsableForAttestation(bundledMeta, bundledRevocation, bundled?.threshold ?? null, pa);
    if (!localOk || !bundledOk) return false;
    return verifyEnvelope(jwk, purgeEnvelope(pa), pa.signature_b64);
  };
  for (const item of verified) {
    if (item.kind !== 'receipt' || !item.redacted) continue;
    if (purgeFactsInBundle.has(item.receipt.fact_id)) continue;
    const local = await db.prepare('SELECT 1 FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, item.receipt.fact_id).first()
      .catch(error => { if (String(error).includes('no such table')) return null; throw error; });
    if (local) continue;
    if (!await verifyPurgeProof(item)) fail('SYNC_UNAUTHENTICATED_PURGE');
  }

  // Replays must match in every field; anything else is a conflict (no writes). A seq held by another entry is a conflict too.
  for (const item of verified) {
    const { attestation, kind } = item;
    // A seq held by a different local entry is a hard conflict for purge events and redacted history.
    // An ordinary receipt in that position diverges instead: it becomes a pending proposal in phase 2.
    if (kind === 'purge' || item.redacted) {
      const occupant = await localAttestationAt(db, owner, collection, item.seq);
      if (occupant && occupant.chain_hash !== attestation.chain_hash) fail('SYNC_CONFLICT');
    }
    if (kind === 'receipt') {
      const existing = await db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
        .bind(owner, collection, item.receipt.request_id).first();
      if (existing) {
        // A redacted receipt carries no attributable actor (N3), so the actor is not compared for it.
        if (RECEIPT_COMPARE.some(k => !(item.redacted && k === 'actor') && existing[k] !== item.receipt[k])) fail('SYNC_CONFLICT');
        if (!item.redacted && existing.digest !== item.receipt.digest) fail('SYNC_CONFLICT');
        if (item.redacted && existing.digest !== 'purged' && !HEX64.test(existing.digest)) fail('SYNC_CONFLICT');
        // M02: a resumed page must find the same receipt/attestation pair, never mix a local gap with a foreign link.
        const existingAtt = await db.prepare(`SELECT seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms
          FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?`).bind(owner, collection, item.receipt.request_id).first();
        if (existingAtt) {
          for (const key of ['seq', 'prev_hash', 'chain_hash', 'key_id', 'alg', 'signature_b64', 'signed_at_ms']) {
            if (existingAtt[key] !== attestation[key]) fail('SYNC_CONFLICT');
          }
        }
        const occupant = await localAttestationAt(db, owner, collection, item.seq);
        if (occupant && occupant.chain_hash !== attestation.chain_hash) fail('SYNC_CONFLICT');
      }
    } else {
      const localPurge = await db.prepare('SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, item.purge.fact_id).first();
      if (localPurge && ['last_version', 'purged_by', 'purged_at_ms'].some(k => localPurge[k] !== item.purge[k])) fail('SYNC_CONFLICT');
      const head = await db.prepare('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').bind(owner, collection, item.purge.fact_id).first();
      if (head && head.version > item.purge.last_version) fail('SYNC_CONFLICT'); // a newer local write: never erase it silently
    }
  }

  // ---- Phase 2: apply verified entries in seq order ----
  const baseClock = Math.max(now, Date.now());
  const expiresAt = baseClock + proposalTtlMs;
  let applied = 0, skipped = 0, conflicts = 0, lastApplied = bundle.since_seq, haltedAtSeq = null;
  const conflictProposals = [];

  const importKey = async attestation => {
    if (!importedKeys.has(attestation.key_id)) return;
    const key = importedKeys.get(attestation.key_id);
    if (!await db.prepare('SELECT 1 FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, key.key_id).first()) {
      // D2(a): peer-supplied revocation metadata is never persisted as authoritative local revocation state.
      await db.prepare(`INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms,revoked_at_ms)
        VALUES(?,?,?,?,?,?,?)`).bind(owner, key.key_id, ATTESTATION_ALG, JSON.stringify(key.public_jwk),
        typeof key.label === 'string' && key.label ? key.label : 'sync-imported', now, null).run();
    }
    importedKeys.delete(attestation.key_id);
  };

  for (const item of verified) {
    const { receipt, attestation, versionRow, redacted, kind, purge } = item;
    if (kind === 'purge') {
      const done = await db.prepare('SELECT chain_hash FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, purge.fact_id).first();
      if (done) { skipped++; lastApplied = item.seq; continue; }
      await importKey(attestation);
      try { await db.batch(purgeStatements(db, owner, collection, purge, attestation, now)); }
      catch (error) { fail(String(error).includes('UNIQUE') ? 'SYNC_CONFLICT' : 'SYNC_APPLY_FAILED'); }
      applied++; lastApplied = item.seq;
      continue;
    }

    const existing = await db.prepare('SELECT digest FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
      .bind(owner, collection, receipt.request_id).first();
    if (existing) {
      const existingAtt = await db.prepare(`SELECT seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms FROM memory_receipt_attestations
        WHERE owner_id=? AND collection_id=? AND request_id=?`).bind(owner, collection, receipt.request_id).first();
      if (existingAtt) {
        for (const key of ['seq', 'prev_hash', 'chain_hash', 'key_id', 'alg', 'signature_b64', 'signed_at_ms']) {
          if (existingAtt[key] !== attestation[key]) fail('SYNC_CONFLICT');
        }
      } else {
        const occupant = await localAttestationAt(db, owner, collection, item.seq);
        if (occupant && occupant.chain_hash !== attestation.chain_hash) fail('SYNC_CONFLICT');
        if (!occupant) {
          await importKey(attestation);
          await db.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, receipt.request_id, attestation.seq, attestation.prev_hash,
            attestation.chain_hash, attestation.key_id, attestation.alg, attestation.signature_b64, attestation.signed_at_ms).run();
        }
      }
      skipped++; lastApplied = item.seq;
      continue;
    }

    await importKey(attestation);
    const head = await db.prepare('SELECT version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?')
      .bind(owner, collection, receipt.fact_id).first();
    const headVersion = head?.version ?? 0;
    const headDeleted = head?.deleted === 1;

    if (redacted) {
      // History of a fact that a signed purge event in this bundle (or already here) erases: keep the chain, never the text.
      if (headVersion !== receipt.version - 1) fail('SYNC_CONFLICT');
      const statements = [];
      if (head && headDeleted) {
        statements.push(db.prepare('UPDATE memory_facts SET deleted=0 WHERE owner_id=? AND collection_id=? AND id=?')
          .bind(owner, collection, receipt.fact_id));
      }
      statements.push(...applyStatements(db, owner, collection, receipt, attestation,
        syntheticPurgedPayload(owner, collection, receipt), 'purged', principal.subject, now, expiresAt));
      try { await db.batch(statements); }
      catch (error) { fail(String(error).includes('SYNC') ? String(error) : 'SYNC_APPLY_FAILED'); }
      applied++; lastApplied = item.seq;
      continue;
    }

    const expectedVersion = receipt.version - 1;
    // M01: two independent writes can compete for the same seq; the later one never overwrites the local ring.
    const seqTaken = !!await localAttestationAt(db, owner, collection, item.seq);
    if (!seqTaken && !headDeleted && headVersion === expectedVersion) {
      const statements = applyStatements(db, owner, collection, receipt, attestation,
        versionRow.payload_json, receipt.digest, principal.subject, now, expiresAt);
      try { await db.batch(statements); }
      catch (error) {
        const raced = await db.prepare('SELECT digest FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
          .bind(owner, collection, receipt.request_id).first();
        if (raced && raced.digest === receipt.digest) { skipped++; lastApplied = item.seq; continue; }
        if (raced) fail('SYNC_CONFLICT');
        const code = ['VERSION_CONFLICT', 'DELETED_ID', 'NOT_FOUND', 'CAPACITY_REACHED', 'APPROVAL_REQUIRED'].find(c => String(error).includes(c));
        fail(code ?? 'SYNC_APPLY_FAILED');
      }
      applied++; lastApplied = item.seq;
      continue;
    }

    // Divergent concurrent history: never overwrite, create a pending proposal for the owner.
    let remote = {};
    if (receipt.operation === 'put') {
      try { remote = JSON.parse(versionRow.payload_json); } catch { fail('SYNC_TAMPERED'); }
    }
    const localVersion = headVersion;
    const conflictRequestId = 'sync-conflict-' + (await hash(JSON.stringify([owner, collection, receipt.request_id, localVersion]))).slice(0, 24);
    const payload = {
      collection, request_id: conflictRequestId, fact_id: receipt.fact_id,
      operation: receipt.operation, expected_version: localVersion,
    };
    if (receipt.operation === 'put') {
      Object.assign(payload, {
        content: remote.content, source: remote.source, observed_at: remote.observed_at,
        valid_from: remote.valid_from, expires_at: remote.expires_at ?? null,
      });
      // M05: carry links and witnesses into the proposal, never drop them.
      if (remote.links !== undefined) payload.links = remote.links;
      if (remote.witnesses !== undefined) payload.witnesses = remote.witnesses;
    }
    const digest = await hash(JSON.stringify({ owner_id: owner, ...payload }));
    const proposalId = crypto.randomUUID();
    await db.prepare(`INSERT INTO memory_proposals(id,owner_id,collection_id,request_id,digest,payload_json,fact_id,operation,expected_version,creator,created_at_ms,expires_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,collection_id,request_id) DO NOTHING`)
      .bind(proposalId, owner, collection, conflictRequestId, digest, JSON.stringify(payload), receipt.fact_id,
        receipt.operation, localVersion, 'sync:conflict', now, expiresAt).run();
    const stored = await db.prepare('SELECT * FROM memory_proposals WHERE owner_id=? AND collection_id=? AND request_id=?')
      .bind(owner, collection, conflictRequestId).first();
    if (!stored || stored.digest !== digest) fail('SYNC_CONFLICT');
    conflicts++;
    conflictProposals.push({
      proposal_id: stored.id, request_id: conflictRequestId, fact_id: receipt.fact_id,
      operation: receipt.operation, expected_version: localVersion, source_request_id: receipt.request_id,
    });
    // M01: the remote ring at this seq is not installed here, so its successors would not chain onto the local ring.
    // Stop the page; the cursor stays before the divergence until the owner resolves the proposal.
    haltedAtSeq = item.seq;
    break;
  }

  const lastSeq = haltedAtSeq !== null ? lastApplied : (verified.length ? verified[verified.length - 1].seq : bundle.since_seq);
  return { ok: true, applied, skipped, conflicts, conflict_proposals: conflictProposals, last_seq: lastSeq, ...(haltedAtSeq !== null && { halted_at_seq: haltedAtSeq }) };
}

/**
 * Signed receipt sync protocol (Worker-safe, WebCrypto only).
 * Exports a hash-chained delta of signed receipts and applies a verified delta without ever trusting the sender:
 * every signature, hash-chain link and payload digest is verified before a single row is written.
 * Divergent writes on the same fact are never silently overwritten: they become pending proposals for the owner.
 */
import { MemoryError, authorize, identifier, hash, strict } from './ledger.mjs';
import { GENESIS_HASH, ATTESTATION_ALG, computeChainHash, verifyChainHashSignature } from './attestation.mjs';

export const SYNC_BUNDLE_FORMAT = 'shared-memory-signed-delta-v1';

const fail = code => { throw new MemoryError(code); };
const HEX64 = /^[0-9a-f]{64}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const noPurgeTable = error => { if (String(error).includes('no such table')) return { results: [] }; throw error; };
const payloadDigest = (owner, payloadJson) => hash(JSON.stringify({ owner_id: owner, ...JSON.parse(payloadJson) }));

/** Export the attested receipts of one collection after `since_seq`, in chain order. */
export async function exportSignedDelta(db, principal, args = {}) {
  strict(args, ['collection', 'since_seq', 'limit'], ['collection']);
  const sinceSeq = args.since_seq ?? 0;
  const limit = args.limit ?? 100;
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) fail('INVALID_ARGUMENTS');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID_ARGUMENTS');
  const [owner, collection] = authorize(principal, args.collection, 'memory:read');

  const purgeRows = (await db.prepare('SELECT fact_id FROM memory_purges WHERE owner_id=? AND collection_id=?')
    .bind(owner, collection).all().catch(noPurgeTable)).results ?? [];
  const purgedSet = new Set(purgeRows.map(r => r.fact_id));

  const rows = (await db.prepare(`SELECT a.seq AS seq, a.prev_hash AS prev_hash, a.chain_hash AS chain_hash,
    a.key_id AS key_id, a.alg AS att_alg, a.signature_b64 AS signature_b64, a.signed_at_ms AS signed_at_ms,
    r.request_id AS request_id, r.digest AS digest, r.proposal_id AS proposal_id, r.approval_id AS approval_id,
    r.fact_id AS fact_id, r.operation AS operation, r.version AS version, r.actor AS actor, r.committed_at_ms AS committed_at_ms,
    v.operation AS v_operation, v.payload_json AS payload_json, v.actor AS v_actor, v.recorded_at_ms AS recorded_at_ms,
    k.alg AS key_alg, k.public_key_jwk AS public_key_jwk, k.label AS key_label,
    k.created_at_ms AS key_created_at_ms, k.revoked_at_ms AS key_revoked_at_ms
    FROM memory_receipt_attestations a
    JOIN memory_receipts r ON r.owner_id=a.owner_id AND r.collection_id=a.collection_id AND r.request_id=a.request_id
    LEFT JOIN memory_versions v ON v.owner_id=a.owner_id AND v.collection_id=a.collection_id
      AND v.fact_id=r.fact_id AND v.version=r.version
    LEFT JOIN memory_attestation_keys k ON k.owner_id=a.owner_id AND k.key_id=a.key_id
    WHERE a.owner_id=? AND a.collection_id=? AND a.seq>?
    ORDER BY a.seq ASC LIMIT ?`).bind(owner, collection, sinceSeq, limit + 1).all()).results ?? [];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const keys = new Map();
  const entries = [];
  for (const row of page) {
    const purged = row.digest === 'purged' || purgedSet.has(row.fact_id);
    if (!purged && row.payload_json == null) fail('SYNC_CORRUPT_LEDGER');
    const receipt = {
      owner_id: owner, collection_id: collection, request_id: row.request_id, digest: row.digest,
      proposal_id: row.proposal_id, approval_id: row.approval_id, fact_id: row.fact_id,
      operation: row.operation, version: row.version, actor: row.actor, committed_at_ms: row.committed_at_ms,
    };
    const versionRow = purged ? null : {
      fact_id: row.fact_id, version: row.version, operation: row.v_operation,
      payload_json: row.payload_json, actor: row.v_actor, recorded_at_ms: row.recorded_at_ms,
    };
    const attestation = {
      owner_id: owner, collection_id: collection, request_id: row.request_id, seq: row.seq,
      prev_hash: row.prev_hash, chain_hash: row.chain_hash, key_id: row.key_id, alg: row.att_alg,
      signature_b64: row.signature_b64, signed_at_ms: row.signed_at_ms,
    };
    entries.push({ seq: row.seq, prev_hash: row.prev_hash, chain_hash: row.chain_hash, receipt, version_row: versionRow, attestation, purged });
    if (!keys.has(row.key_id)) {
      let publicJwk = null;
      if (typeof row.public_key_jwk === 'string') { try { publicJwk = JSON.parse(row.public_key_jwk); } catch { publicJwk = null; } }
      keys.set(row.key_id, {
        key_id: row.key_id, alg: row.key_alg ?? row.att_alg, public_jwk: publicJwk,
        label: row.key_label ?? null, created_at_ms: row.key_created_at_ms ?? null, revoked_at_ms: row.key_revoked_at_ms ?? null,
      });
    }
  }

  const lastSeq = entries.length ? entries[entries.length - 1].seq : sinceSeq;
  let tipHash = entries.length ? entries[entries.length - 1].chain_hash : GENESIS_HASH;
  if (!entries.length && sinceSeq > 0) {
    const tip = await db.prepare(`SELECT chain_hash FROM memory_receipt_attestations
      WHERE owner_id=? AND collection_id=? AND seq<=? ORDER BY seq DESC LIMIT 1`).bind(owner, collection, sinceSeq).first();
    tipHash = tip?.chain_hash ?? GENESIS_HASH;
  }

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

/**
 * Verify every entry of a signed delta, then apply it in seq order.
 * A tampered bundle fails before any write. Divergences become pending owner proposals.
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
  if (bundle.keys !== undefined && !Array.isArray(bundle.keys)) fail('SYNC_TAMPERED');

  const bundleKeys = new Map();
  if (!trustRegisteredKeysOnly) {
    for (const key of bundle.keys ?? []) {
      if (!isObject(key) || typeof key.key_id !== 'string') fail('SYNC_TAMPERED');
      if (key.public_jwk) bundleKeys.set(key.key_id, key);
    }
  }

  // ---- Phase 1: verify every entry before writing anything ----
  const entries = bundle.entries;
  let expectedPrev = null;
  if (entries.length) {
    const first = entries[0];
    const firstSeq = isObject(first?.attestation) ? first.attestation.seq ?? first.seq : first?.seq;
    if (firstSeq === 1) expectedPrev = GENESIS_HASH;
    else if (Number.isSafeInteger(firstSeq) && firstSeq > 1) {
      const prevRow = await db.prepare(`SELECT chain_hash FROM memory_receipt_attestations
        WHERE owner_id=? AND collection_id=? AND seq=?`).bind(owner, collection, firstSeq - 1).first();
      if (!prevRow) fail('SYNC_TAMPERED');
      expectedPrev = prevRow.chain_hash;
    } else fail('SYNC_TAMPERED');
  }

  const verified = [];
  const importedKeys = new Map();
  let previousSeq = null;
  for (const entry of entries) {
    if (!isObject(entry)) fail('SYNC_TAMPERED');
    const { receipt, attestation, version_row: versionRowRaw } = entry;
    if (!isObject(receipt) || !isObject(attestation)) fail('SYNC_TAMPERED');

    const seq = attestation.seq ?? entry.seq;
    if (!Number.isSafeInteger(seq) || seq < 1) fail('SYNC_TAMPERED');
    if (entry.seq !== undefined && entry.seq !== seq) fail('SYNC_TAMPERED');
    if (previousSeq !== null && seq !== previousSeq + 1) fail('SYNC_TAMPERED');
    if (entry.prev_hash !== undefined && entry.prev_hash !== attestation.prev_hash) fail('SYNC_TAMPERED');
    if (entry.chain_hash !== undefined && entry.chain_hash !== attestation.chain_hash) fail('SYNC_TAMPERED');

    if (receipt.owner_id !== undefined && receipt.owner_id !== owner) fail('SYNC_TAMPERED');
    if (receipt.collection_id !== undefined && receipt.collection_id !== collection) fail('SYNC_TAMPERED');
    if (attestation.owner_id !== undefined && attestation.owner_id !== owner) fail('SYNC_TAMPERED');
    if (attestation.collection_id !== undefined && attestation.collection_id !== collection) fail('SYNC_TAMPERED');
    if (attestation.request_id !== undefined && attestation.request_id !== receipt.request_id) fail('SYNC_TAMPERED');
    if (typeof receipt.request_id !== 'string' || typeof receipt.fact_id !== 'string') fail('SYNC_TAMPERED');
    if (typeof receipt.proposal_id !== 'string' || !receipt.proposal_id || typeof receipt.approval_id !== 'string' || !receipt.approval_id) fail('SYNC_TAMPERED');
    try { identifier(receipt.request_id); identifier(receipt.fact_id); } catch { fail('SYNC_TAMPERED'); }
    if (!['put', 'delete'].includes(receipt.operation)) fail('SYNC_TAMPERED');
    if (!Number.isSafeInteger(receipt.version) || receipt.version < 1) fail('SYNC_TAMPERED');
    if (typeof receipt.actor !== 'string' || !receipt.actor) fail('SYNC_TAMPERED');
    if (!Number.isSafeInteger(receipt.committed_at_ms) || receipt.committed_at_ms < 0) fail('SYNC_TAMPERED');
    if (typeof receipt.digest !== 'string') fail('SYNC_TAMPERED');
    if (typeof attestation.key_id !== 'string' || !attestation.key_id) fail('SYNC_TAMPERED');
    if (typeof attestation.signature_b64 !== 'string' || !attestation.signature_b64) fail('SYNC_TAMPERED');
    if (typeof attestation.prev_hash !== 'string' || !HEX64.test(attestation.prev_hash)) fail('SYNC_TAMPERED');
    if (typeof attestation.chain_hash !== 'string' || !HEX64.test(attestation.chain_hash)) fail('SYNC_TAMPERED');
    if (!Number.isSafeInteger(attestation.signed_at_ms) || attestation.signed_at_ms < 0) fail('SYNC_TAMPERED');
    if (attestation.alg !== ATTESTATION_ALG) fail('SYNC_TAMPERED');

    // Hash-chain continuity.
    if (attestation.prev_hash !== expectedPrev) fail('SYNC_TAMPERED');

    const purged = entry.purged === true || receipt.digest === 'purged';
    if (purged) {
      if (receipt.digest !== 'purged') fail('SYNC_TAMPERED');
      if (versionRowRaw !== null && versionRowRaw !== undefined) fail('SYNC_TAMPERED'); // never accept payload for a purged fact
    } else {
      if (!HEX64.test(receipt.digest)) fail('SYNC_TAMPERED');
      const recomputed = await computeChainHash(receipt, attestation.prev_hash);
      if (recomputed !== attestation.chain_hash) fail('SYNC_TAMPERED');
    }

    // Signature against the owner key already registered locally (or bundled when explicitly trusted).
    const keyRow = await db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?')
      .bind(owner, attestation.key_id).first();
    let publicJwk, revokedAt;
    if (keyRow) {
      if (keyRow.alg !== ATTESTATION_ALG) fail('SYNC_TAMPERED');
      try { publicJwk = JSON.parse(keyRow.public_key_jwk); } catch { fail('SYNC_TAMPERED'); }
      revokedAt = keyRow.revoked_at_ms;
    } else {
      if (trustRegisteredKeysOnly) fail('SYNC_UNTRUSTED_KEY');
      const bundled = bundleKeys.get(attestation.key_id);
      if (!bundled || !isObject(bundled.public_jwk)) fail('SYNC_UNTRUSTED_KEY');
      publicJwk = bundled.public_jwk;
      revokedAt = bundled.revoked_at_ms ?? null;
      importedKeys.set(attestation.key_id, bundled);
    }
    if (revokedAt !== null && revokedAt !== undefined && revokedAt <= attestation.signed_at_ms) fail('KEY_REVOKED');
    if (!await verifyChainHashSignature(publicJwk, attestation.chain_hash, attestation.signature_b64)) fail('SYNC_TAMPERED');

    // Payload digest binding (non-purged entries only).
    let versionRow = null;
    if (!purged) {
      if (!isObject(versionRowRaw) || typeof versionRowRaw.payload_json !== 'string') fail('SYNC_TAMPERED');
      if (versionRowRaw.fact_id !== undefined && versionRowRaw.fact_id !== receipt.fact_id) fail('SYNC_TAMPERED');
      if (versionRowRaw.version !== undefined && versionRowRaw.version !== receipt.version) fail('SYNC_TAMPERED');
      if (versionRowRaw.operation !== undefined && versionRowRaw.operation !== receipt.operation) fail('SYNC_TAMPERED');
      let computedDigest;
      try { computedDigest = await payloadDigest(owner, versionRowRaw.payload_json); } catch { fail('SYNC_TAMPERED'); }
      if (computedDigest !== receipt.digest) fail('SYNC_TAMPERED');
      versionRow = {
        fact_id: receipt.fact_id, version: receipt.version, operation: receipt.operation,
        payload_json: versionRowRaw.payload_json,
      };
    }

    verified.push({ seq, receipt, attestation, versionRow, purged });
    expectedPrev = attestation.chain_hash;
    previousSeq = seq;
  }

  // Existing receipts: same digest is an idempotent replay; a different digest is a conflict (no writes).
  for (const item of verified) {
    const existing = await db.prepare('SELECT digest FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
      .bind(owner, collection, item.receipt.request_id).first();
    if (existing && existing.digest !== item.receipt.digest) fail('SYNC_CONFLICT');
  }

  // ---- Phase 2: apply verified entries in seq order ----
  const baseClock = Math.max(now, Date.now());
  const expiresAt = baseClock + proposalTtlMs;
  let applied = 0, skipped = 0, conflicts = 0;
  const conflictProposals = [];
  const purgedFacts = new Set();

  for (const item of verified) {
    const { receipt, attestation, versionRow, purged } = item;
    const existing = await db.prepare('SELECT digest FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
      .bind(owner, collection, receipt.request_id).first();
    if (existing) {
      const existingAtt = await db.prepare(`SELECT 1 FROM memory_receipt_attestations
        WHERE owner_id=? AND collection_id=? AND request_id=?`).bind(owner, collection, receipt.request_id).first();
      if (!existingAtt) {
        const seqTaken = await db.prepare(`SELECT 1 FROM memory_receipt_attestations
          WHERE owner_id=? AND collection_id=? AND seq=?`).bind(owner, collection, attestation.seq).first();
        if (!seqTaken) {
          await db.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
            VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, receipt.request_id, attestation.seq, attestation.prev_hash,
            attestation.chain_hash, attestation.key_id, attestation.alg, attestation.signature_b64, attestation.signed_at_ms).run();
        }
      }
      if (purged) purgedFacts.add(receipt.fact_id);
      skipped++;
      continue;
    }

    // Register bundle keys explicitly trusted by the caller (only when trustRegisteredKeysOnly=false).
    if (importedKeys.has(attestation.key_id)) {
      const key = importedKeys.get(attestation.key_id);
      const existingKey = await db.prepare('SELECT 1 FROM memory_attestation_keys WHERE owner_id=? AND key_id=?')
        .bind(owner, key.key_id).first();
      if (!existingKey) {
        await db.prepare(`INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms,revoked_at_ms)
          VALUES(?,?,?,?,?,?,?)`).bind(owner, key.key_id, ATTESTATION_ALG, JSON.stringify(key.public_jwk),
          typeof key.label === 'string' && key.label ? key.label : 'sync-imported', now, key.revoked_at_ms ?? null).run();
      }
      importedKeys.delete(attestation.key_id);
    }

    const head = await db.prepare('SELECT version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?')
      .bind(owner, collection, receipt.fact_id).first();
    const headVersion = head?.version ?? 0;
    const headDeleted = head?.deleted === 1;

    if (purged) {
      if (headVersion !== receipt.version - 1) fail('SYNC_CONFLICT');
      const statements = [];
      if (head && headDeleted) {
        // Temporarily lift the logical delete so the commit trigger can accept the next tombstoned receipt.
        statements.push(db.prepare('UPDATE memory_facts SET deleted=0 WHERE owner_id=? AND collection_id=? AND id=?')
          .bind(owner, collection, receipt.fact_id));
      }
      statements.push(...applyStatements(db, owner, collection, receipt, attestation,
        syntheticPurgedPayload(owner, collection, receipt), 'purged', principal.subject, now, expiresAt));
      try { await db.batch(statements); }
      catch (error) { fail(String(error).includes('SYNC') ? String(error) : 'SYNC_APPLY_FAILED'); }
      purgedFacts.add(receipt.fact_id);
      applied++;
      continue;
    }

    const expectedVersion = receipt.version - 1;
    if (!headDeleted && headVersion === expectedVersion) {
      const statements = applyStatements(db, owner, collection, receipt, attestation,
        versionRow.payload_json, receipt.digest, principal.subject, now, expiresAt);
      try { await db.batch(statements); }
      catch (error) {
        const raced = await db.prepare('SELECT digest FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?')
          .bind(owner, collection, receipt.request_id).first();
        if (raced && raced.digest === receipt.digest) { skipped++; continue; }
        if (raced) fail('SYNC_CONFLICT');
        const code = ['VERSION_CONFLICT', 'DELETED_ID', 'NOT_FOUND', 'CAPACITY_REACHED', 'APPROVAL_REQUIRED'].find(c => String(error).includes(c));
        fail(code ?? 'SYNC_APPLY_FAILED');
      }
      applied++;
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
  }

  // Purge tombstones: remove all text and keep the fact ID permanently deleted.
  for (const factId of purgedFacts) {
    const head = await db.prepare('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?')
      .bind(owner, collection, factId).first();
    const maxReceipt = await db.prepare(`SELECT MAX(version) AS version FROM memory_receipts
      WHERE owner_id=? AND collection_id=? AND fact_id=?`).bind(owner, collection, factId).first();
    const lastVersion = head?.version ?? maxReceipt?.version ?? 1;
    await db.batch([
      db.prepare(`INSERT INTO memory_purges(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms)
        VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,collection_id,fact_id) DO NOTHING`)
        .bind(owner, collection, factId, lastVersion, principal.subject, now),
      db.prepare('DELETE FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId),
      db.prepare(`UPDATE memory_facts SET deleted=1,indexed_version=0,indexed_fingerprint=NULL,updated_at_ms=?
        WHERE owner_id=? AND collection_id=? AND id=?`).bind(now, owner, collection, factId),
      db.prepare(`UPDATE memory_approvals SET digest='purged',expires_at_ms=0
        WHERE owner_id=? AND collection_id=? AND proposal_id IN
        (SELECT id FROM memory_proposals WHERE owner_id=? AND collection_id=? AND fact_id=?)`)
        .bind(owner, collection, owner, collection, factId),
      db.prepare(`UPDATE memory_proposals SET digest='purged',expires_at_ms=0,
        payload_json=json_object('collection',collection_id,'request_id',request_id,'fact_id',fact_id,
          'operation',operation,'expected_version',expected_version,'purged',json('true'))
        WHERE owner_id=? AND collection_id=? AND fact_id=?`).bind(owner, collection, factId),
      db.prepare(`UPDATE memory_receipts SET digest='purged' WHERE owner_id=? AND collection_id=? AND fact_id=?`)
        .bind(owner, collection, factId),
      db.prepare('DELETE FROM memory_index_jobs WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId),
      db.prepare(`INSERT INTO memory_index_jobs(owner_id,collection_id,fact_id,version,operation)
        VALUES(?,?,?,?,'purge')`).bind(owner, collection, factId, lastVersion),
    ]);
  }

  const lastSeq = verified.length ? verified[verified.length - 1].seq : (bundle.last_seq ?? bundle.since_seq ?? 0);
  return { ok: true, applied, skipped, conflicts, conflict_proposals: conflictProposals, last_seq: lastSeq };
}

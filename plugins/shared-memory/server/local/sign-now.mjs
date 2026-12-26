/**
 * Explicit local-only "Sign now": attest exactly one existing committed receipt from memory_proposals.payload_json.
 * It never creates a version or receipt, never changes fact/proposal/approval rows, never signs in batch and has no
 * MCP/web/env-passphrase/unsigned/auto-sign fallback. Only a local file-backed key unlocked from an interactive TTY
 * prompt is accepted. Before signing it reconstructs and validates proposal/version/receipt/approval coherence and
 * refuses purges, unreconstructible deletes, revocations, invalid timestamps, races after awaits, and late signatures
 * that would make the seq-ordered sync delta not reproducible on a fresh replica. Node-only; never imported by Worker.
 */
import { MemoryError, authorize, identifier, hash, normalizeCommand } from '../src/memory/ledger.mjs';
import {
  ATTESTATION_ALG, LATE_ATTESTATION_THRESHOLD_MS, attachReceiptAttestation, chainTip, computeChainHash,
  isLateAttestation, keyRevocationState, keyUsableForAttestation, verifyFactAttestation
} from '../src/memory/attestation.mjs';
import { resolveSigner, localSigningConfigured } from './keys.mjs';
import { sanitize } from './review.mjs';
import { safeEq } from './web-security.mjs';

export { LATE_ATTESTATION_THRESHOLD_MS };
export const SIGN_NOW_RESULT_FORMAT = 'shared-memory-sign-now-result-v1';
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ID_LENGTH = 200;
const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeTime = value => Number.isSafeInteger(value) && value >= 0;
const textLike = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !value.includes('\0');
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = value => new Date(value).toISOString();
const id = (value, code = 'SIGN_NOW_INCOHERENT') => { try { return identifier(value); } catch { fail(code); } };

async function rows(db, sql, ...args) {
  return (await db.prepare(sql).bind(...args).all()).results ?? [];
}
async function one(db, sql, ...args) {
  return await db.prepare(sql).bind(...args).first();
}
async function optionalOne(db, sql, ...args) {
  try { return await one(db, sql, ...args); }
  catch (error) { if (String(error?.message ?? error).includes('no such table')) return null; throw error; }
}

/** Resolve exactly one receipt for owner/collection. Ambiguous selectors are always refused. */
async function resolveReceiptRow(db, owner, collection, selector) {
  if (!isObj(selector)) fail('SIGN_NOW_INCOHERENT');
  const pick = async (sql, args) => {
    const list = await rows(db, sql, owner, collection, ...args);
    if (list.length > 1) fail('SIGN_NOW_AMBIGUOUS');
    if (!list.length) fail('SIGN_NOW_NOT_FOUND');
    return list[0];
  };
  if (selector.request_id !== undefined) {
    if (typeof selector.request_id !== 'string' || !selector.request_id) fail('SIGN_NOW_INCOHERENT');
    return pick('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?', [selector.request_id]);
  }
  if (selector.proposal_id !== undefined) {
    if (typeof selector.proposal_id !== 'string' || !selector.proposal_id) fail('SIGN_NOW_INCOHERENT');
    return pick('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND proposal_id=?', [selector.proposal_id]);
  }
  if (selector.fact_id !== undefined) {
    if (typeof selector.fact_id !== 'string' || !selector.fact_id || !Number.isSafeInteger(selector.version) || selector.version < 1) fail('SIGN_NOW_INCOHERENT');
    return pick('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', [selector.fact_id, selector.version]);
  }
  if (selector.target !== undefined) {
    if (typeof selector.target !== 'string' || !selector.target) fail('SIGN_NOW_INCOHERENT');
    const byRequest = await rows(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?', owner, collection, selector.target);
    if (byRequest.length > 1) fail('SIGN_NOW_AMBIGUOUS');
    if (byRequest.length === 1) return byRequest[0];
    const byProposal = await rows(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND proposal_id=?', owner, collection, selector.target);
    if (byProposal.length > 1) fail('SIGN_NOW_AMBIGUOUS');
    if (byProposal.length === 1) return byProposal[0];
    const byFact = await rows(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? ORDER BY version', owner, collection, selector.target);
    if (byFact.length > 1) fail('SIGN_NOW_AMBIGUOUS');
    if (byFact.length === 1) return byFact[0];
    fail('SIGN_NOW_NOT_FOUND');
  }
  fail('SIGN_NOW_INCOHERENT');
}

async function readState(db, owner, collection, requestId) {
  const receipt = await one(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?', owner, collection, requestId);
  if (!receipt) fail('SIGN_NOW_RACE');
  const proposal = await one(db, 'SELECT * FROM memory_proposals WHERE owner_id=? AND collection_id=? AND id=?', owner, collection, receipt.proposal_id);
  const approval = await one(db, 'SELECT * FROM memory_approvals WHERE owner_id=? AND collection_id=? AND id=?', owner, collection, receipt.approval_id);
  const version = await one(db, 'SELECT * FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, receipt.fact_id, receipt.version);
  const previousVersion = receipt.version > 1
    ? await one(db, 'SELECT * FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, receipt.fact_id, receipt.version - 1)
    : null;
  const purge = await optionalOne(db, 'SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?', owner, collection, receipt.fact_id);
  const existing = await one(db, 'SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?', owner, collection, receipt.request_id);
  const factHead = await one(db, 'SELECT version,deleted,updated_at_ms FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?', owner, collection, receipt.fact_id);
  const factReceipts = await rows(db, `SELECT r.request_id,r.fact_id,r.version,r.operation,r.digest,r.actor,r.committed_at_ms,a.seq AS att_seq
    FROM memory_receipts r LEFT JOIN memory_receipt_attestations a
      ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
    WHERE r.owner_id=? AND r.collection_id=? AND r.fact_id=? ORDER BY r.version,r.request_id`, owner, collection, receipt.fact_id);
  const factVersions = await rows(db, 'SELECT version,operation,actor,recorded_at_ms,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? ORDER BY version', owner, collection, receipt.fact_id);
  const tip = await chainTip(db, owner, collection);
  const state = { receipt, proposal, approval, version, previousVersion, purge: purge ?? null, existingAttestation: existing,
    factHead, factReceipts, factVersions, chainTip: { seq: tip.seq, chain_hash: tip.chain_hash } };
  return { state, snapshot: JSON.stringify(state) };
}

function validateReceiptFields(receipt, owner, collection) {
  if (receipt.owner_id !== owner || receipt.collection_id !== collection) fail('SIGN_NOW_INCOHERENT');
  id(receipt.request_id); id(receipt.fact_id); id(receipt.proposal_id); id(receipt.approval_id);
  if (!['put', 'delete'].includes(receipt.operation)) fail('SIGN_NOW_INCOHERENT');
  if (!Number.isSafeInteger(receipt.version) || receipt.version < 1) fail('SIGN_NOW_INCOHERENT');
  if (typeof receipt.digest !== 'string' || !HEX64.test(receipt.digest)) {
    if (receipt.digest === 'purged') fail('SIGN_NOW_PURGED');
    fail('SIGN_NOW_INCOHERENT');
  }
  if (receipt.digest === 'purged' || receipt.actor === 'purged') fail('SIGN_NOW_PURGED');
  if (!textLike(receipt.actor)) fail('SIGN_NOW_INCOHERENT');
  if (!safeTime(receipt.committed_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
}

function validateCoherentState(state, owner, collection, collectionCode = 'SIGN_NOW_INCOHERENT') {
  const { receipt, proposal, approval, version, previousVersion, purge, factHead } = state;
  if (purge || receipt.digest === 'purged' || receipt.actor === 'purged') fail('SIGN_NOW_PURGED');
  validateReceiptFields(receipt, owner, collection);
  if (!factHead) fail(collectionCode);
  if (!safeTime(factHead.updated_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
  if (!Number.isSafeInteger(factHead.version) || factHead.version < receipt.version || ![0, 1].includes(factHead.deleted)) fail(collectionCode);
  if (receipt.operation === 'delete' && (factHead.version !== receipt.version || factHead.deleted !== 1)) fail(collectionCode);
  if (receipt.operation === 'put' && factHead.version === receipt.version && factHead.deleted !== 0) fail(collectionCode);
  if (!proposal) fail('SIGN_NOW_PROPOSAL_MISSING');
  if (!safeTime(proposal.created_at_ms) || !safeTime(proposal.expires_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
  if (proposal.owner_id !== owner || proposal.collection_id !== collection || proposal.id !== receipt.proposal_id
    || proposal.request_id !== receipt.request_id || proposal.digest !== receipt.digest
    || proposal.fact_id !== receipt.fact_id || proposal.operation !== receipt.operation
    || proposal.expected_version !== receipt.version - 1 || proposal.status !== 'consumed'
    || !textLike(proposal.creator) || proposal.expires_at_ms < proposal.created_at_ms) fail(collectionCode);
  let parsed;
  try { parsed = JSON.parse(proposal.payload_json); } catch { fail(collectionCode); }
  let normalized;
  try { normalized = normalizeCommand(parsed); } catch { fail(collectionCode); }
  if (proposal.payload_json !== JSON.stringify(normalized)) fail(collectionCode);
  if (normalized.collection !== collection || normalized.request_id !== receipt.request_id || normalized.fact_id !== receipt.fact_id
    || normalized.operation !== receipt.operation || normalized.expected_version !== receipt.version - 1) fail(collectionCode);

  if (!approval) fail('SIGN_NOW_APPROVAL_MISSING');
  if (!safeTime(approval.approved_at_ms) || !safeTime(approval.expires_at_ms) || !safeTime(approval.consumed_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
  if (approval.owner_id !== owner || approval.collection_id !== collection || approval.id !== receipt.approval_id
    || approval.proposal_id !== receipt.proposal_id || approval.digest !== receipt.digest
    || !textLike(approval.approved_by) || approval.consumed_at_ms !== receipt.committed_at_ms
    || approval.expires_at_ms < approval.approved_at_ms) fail(collectionCode);

  if (!version) fail('SIGN_NOW_VERSION_MISSING');
  if (!safeTime(version.recorded_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
  if (version.owner_id !== owner || version.collection_id !== collection || version.fact_id !== receipt.fact_id
    || version.version !== receipt.version || version.operation !== receipt.operation
    || version.actor !== receipt.actor || version.recorded_at_ms !== receipt.committed_at_ms
    || version.payload_json !== proposal.payload_json) fail(collectionCode);
  return normalized;
}

async function computeDigest(owner, command) {
  return await hash(JSON.stringify({ owner_id: owner, ...command }));
}

/** Validate the seq-order/replica compatibility of appending this receipt attestation at the current tip. */
function validateReplicaOrder(state, versionNumber) {
  const byVersion = new Map();
  for (const row of state.factReceipts) {
    if (byVersion.has(row.version)) fail('SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
    byVersion.set(row.version, row);
  }
  if (!byVersion.has(versionNumber)) fail('SIGN_NOW_INCOHERENT');
  let previousSeq = 0;
  for (let v = 1; v < versionNumber; v++) {
    const row = byVersion.get(v);
    if (!row || row.att_seq === null || row.att_seq === undefined) fail('SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
    if (!Number.isSafeInteger(row.att_seq) || row.att_seq <= previousSeq) fail('SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
    previousSeq = row.att_seq;
  }
  const versions = new Set(state.factVersions.map(v => v.version));
  for (let v = 1; v < versionNumber; v++) if (!versions.has(v)) fail('SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
  for (const row of state.factReceipts) {
    if (row.version > versionNumber && row.att_seq !== null && row.att_seq !== undefined) fail('SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
  }
  if (state.existingAttestation) fail('SIGN_NOW_RACE');
  return { tip_seq: state.chainTip.seq, tip_hash: state.chainTip.chain_hash, new_seq: state.chainTip.seq + 1,
    prior_versions_attested: Math.max(0, versionNumber - 1) };
}

function existingResult(owner, collection, receipt, existing, verified) {
  return { format: SIGN_NOW_RESULT_FORMAT, status: 'already_attested', owner_id: owner, collection, fact_id: receipt.fact_id,
    version: receipt.version, request_id: receipt.request_id, key_id: existing.key_id, seq: existing.seq, chain_hash: existing.chain_hash,
    signed_at_ms: existing.signed_at_ms, committed_at_ms: receipt.committed_at_ms,
    late_attestation: isLateAttestation(receipt, existing), new_version_created: false, new_receipt_created: false };
}

/**
 * Build and verify one Sign now plan. The principal must hold memory:approve for the selected collection.
 * Returns a plan containing a canonical snapshot for post-await race comparison and the exact displayed data.
 */
export async function buildSignNowPlan(db, principal, selector) {
  if (!isObj(selector)) fail('SIGN_NOW_INCOHERENT');
  const [owner, collection] = authorize(principal, selector.collection, 'memory:approve');
  const selected = await resolveReceiptRow(db, owner, collection, selector);
  const { state, snapshot } = await readState(db, owner, collection, selected.request_id);
  if (state.receipt.request_id !== selected.request_id) fail('SIGN_NOW_RACE');

  const normalized = validateCoherentState(state, owner, collection);
  const digest = await computeDigest(owner, normalized);
  if (digest !== state.receipt.digest) fail('SIGN_NOW_DIGEST_MISMATCH');

  let deletedTarget = null;
  if (state.receipt.operation === 'delete') {
    const prev = state.previousVersion;
    const prevReceipt = state.factReceipts.find(row => row.version === state.receipt.version - 1);
    if (!prev || !prevReceipt || prev.operation !== 'put' || !textLike(prev.actor) || !safeTime(prev.recorded_at_ms)) fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE');
    if (prev.version !== state.receipt.version - 1 || prev.fact_id !== state.receipt.fact_id) fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE');
    let prevParsed, prevNormalized;
    try { prevParsed = JSON.parse(prev.payload_json); } catch { fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE'); }
    try { prevNormalized = normalizeCommand(prevParsed); } catch { fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE'); }
    if (prev.payload_json !== JSON.stringify(prevNormalized) || prevNormalized.collection !== collection
      || prevNormalized.fact_id !== state.receipt.fact_id || prevNormalized.operation !== 'put'
      || prevNormalized.expected_version !== state.receipt.version - 2) fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE');
    if (prevReceipt.digest === 'purged' || prevReceipt.digest !== await computeDigest(owner, prevNormalized)) fail('SIGN_NOW_DELETE_UNRECONSTRUCTIBLE');
    deletedTarget = { version: prev.version, command: prevNormalized, receipt: prevReceipt };
  }

  if (state.existingAttestation) {
    const verified = await verifyFactAttestation(db, owner, collection, state.receipt.fact_id, state.receipt.version, { requireLatestHead: false });
    if (verified.status !== 'verified') fail('SIGN_NOW_ALREADY_ATTESTED_INVALID');
    const existing = existingResult(owner, collection, state.receipt, state.existingAttestation, verified);
    return { principal, owner_id: owner, collection, selector, receipt: state.receipt, proposal: state.proposal, approval: state.approval,
      version: state.version, command: normalized, deletedTarget, digest, snapshot, state, existing_result: existing,
      already_attested: true, compatibility: null };
  }

  const compatibility = validateReplicaOrder(state, state.receipt.version);
  return { principal, owner_id: owner, collection, selector, receipt: state.receipt, proposal: state.proposal, approval: state.approval,
    version: state.version, command: normalized, deletedTarget, digest, snapshot, state, already_attested: false,
    compatibility, existing_result: null };
}

/** Resolve a local file-backed signer with an explicit TTY passphrase callback (no env passphrase, no external signer). */
export async function resolveSignNowSigner(db, { keysDir, owner, promptPassphrase = null } = {}) {
  if (!keysDir || !localSigningConfigured(keysDir)) fail('SIGN_NOW_LOCAL_KEY_REQUIRED');
  const checkFile = signer => {
    if (!signer) fail('SIGN_NOW_LOCAL_KEY_REQUIRED');
    if (signer.external === true) fail('SIGN_NOW_FILE_KEY_REQUIRED');
    if (typeof signer.key_id !== 'string' || typeof signer.sign !== 'function') fail('SIGN_NOW_FILE_KEY_REQUIRED');
    return signer;
  };
  let signer;
  try { signer = await resolveSigner(db, { keysDir, owner }); }
  catch (error) {
    if (error?.code !== 'PASSPHRASE_REQUIRED') throw error;
    if (typeof promptPassphrase !== 'function') fail('PASSPHRASE_REQUIRED');
    const entered = await promptPassphrase();
    if (typeof entered !== 'string' || !entered) fail('PASSPHRASE_REQUIRED');
    signer = await resolveSigner(db, { keysDir, owner, passphrase: entered });
  }
  return checkFile(signer);
}

/** Confirmation must match the full 64-hex digest shown to the owner (timing-safe comparison). */
export function assertSignNowConfirmation(answer, digest) {
  if (typeof digest !== 'string' || !HEX64.test(digest)) fail('SIGN_NOW_INCOHERENT');
  const typed = String(answer ?? '').trim().toLowerCase();
  if (!safeEq(typed, digest)) fail('SIGN_NOW_CONFIRMATION_MISMATCH');
}

const indent = text => sanitize(text).split('\n').map(line => `  | ${line}`).join('\n');
function evidenceLines(command, label = '') {
  const links = Array.isArray(command?.links) ? command.links : [];
  const witnesses = Array.isArray(command?.witnesses) ? command.witnesses : [];
  const lines = [links.length ? `Links${label}:` : `Links${label}: (none)`];
  for (const link of links) lines.push(`  - ${sanitize(String(link?.type ?? ''))} -> ${sanitize(String(link?.target_id ?? ''))}`);
  lines.push(witnesses.length ? `Witnesses${label}:` : `Witnesses${label}: (none)`);
  for (const witness of witnesses) {
    const fields = Object.entries(witness ?? {}).filter(([key]) => key !== 'kind')
      .map(([key, value]) => `${sanitize(key)}=${sanitize(typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value))}`).join(' ');
    lines.push(`  - ${sanitize(String(witness?.kind ?? ''))}${fields ? ' ' + fields : ''}`);
  }
  return lines;
}

/** Safe full terminal preview: every untrusted field is sanitized, content is complete (never truncated). */
export function formatSignNowPreview(plan, { now = Date.now() } = {}) {
  const r = plan.receipt, p = plan.proposal, a = plan.approval, v = plan.version, c = plan.command;
  const lateNow = isLateAttestation(r, { signed_at_ms: now });
  const lines = [
    'SIGN NOW — attest ONE existing committed receipt (no new version and no new receipt)',
    `Owner: ${sanitize(plan.owner_id)}`,
    `Collection: ${sanitize(plan.collection)}`,
    `Fact: ${sanitize(r.fact_id)}`,
    `Operation: ${sanitize(r.operation)}`,
    `Version: v${r.version} (expected_version ${c.expected_version})`,
    `Receipt request: ${sanitize(r.request_id)}`,
    `Digest (SHA-256, full): ${plan.digest}`,
    `Proposal: ${sanitize(p.id)} status=${sanitize(p.status)} creator=${sanitize(p.creator)} created=${iso(p.created_at_ms)} (${p.created_at_ms})`,
    `Approval: ${sanitize(a.id)} approved_by=${sanitize(a.approved_by)} approved=${iso(a.approved_at_ms)} (${a.approved_at_ms}) consumed=${iso(a.consumed_at_ms)} (${a.consumed_at_ms})`,
    `Receipt provenance: actor=${sanitize(r.actor)} committed=${iso(r.committed_at_ms)} (${r.committed_at_ms})`,
    `Version row: v${v.version} ${sanitize(v.operation)} actor=${sanitize(v.actor)} recorded=${iso(v.recorded_at_ms)} (${v.recorded_at_ms})`
  ];
  if (r.operation === 'put') {
    lines.push(`Source: ${sanitize(c.source)}`, `Observed at: ${sanitize(c.observed_at)}`,
      `Valid from: ${sanitize(c.valid_from)}`, `Valid until: ${c.expires_at === null ? 'No expiry' : sanitize(c.expires_at)}`,
      'Content (complete, exact except terminal control/bidi sanitization):', indent(c.content), ...evidenceLines(c));
  } else {
    const prev = plan.deletedTarget;
    lines.push(`Delete operation: v${r.version} deletes the fact whose target version is v${prev.version}; no content is in the delete command itself.`,
      `Deleted target v${prev.version} source: ${sanitize(prev.command.source)}`, `Deleted target observed at: ${sanitize(prev.command.observed_at)}`,
      `Deleted target valid from: ${sanitize(prev.command.valid_from)}`, `Deleted target valid until: ${prev.command.expires_at === null ? 'No expiry' : sanitize(prev.command.expires_at)}`,
      `Deleted content from target v${prev.version} (complete, exact except terminal control/bidi sanitization):`, indent(prev.command.content),
      ...evidenceLines(prev.command, ` (target v${prev.version})`));
  }
  lines.push(
    `Chain/replica compatibility: current tip seq ${plan.compatibility.tip_seq} (${plan.compatibility.tip_hash}); this attestation will be appended at seq ${plan.compatibility.new_seq}. Versions 1..${r.version - 1} are already attested in increasing seq order and no later version is attested, so the seq-ordered sync delta remains reproducible on a fresh replica.`,
    'Attestation semantics (today): this signs the existing committed receipt only. It does not create a new version or receipt, does not change the fact, and is not a new approval of the content.',
    `Late-attestation indicator: signatures made more than ${Math.round(LATE_ATTESTATION_THRESHOLD_MS / 60000)} minutes after committed_at_ms are reported as late_attestation: true; at the current clock this would be late_attestation: ${lateNow}. It marks delayed attestation only, not proof of re-approval or of consent at commit time.`,
    `Already attested: no`
  );
  return lines.join('\n');
}

/**
 * Sign the exact plan snapshot inside one local SQLite write transaction. Rebuilds and validates the plan again
 * after every await, checks key revocation/sequence thresholds and timestamps before signing, inserts only the
 * receipt attestation, verifies it before commit, and never touches versions, receipts, proposals or approvals.
 */
export async function commitSignNow(db, { principal, selector, expectedSnapshot, expectedDigest, signer, now = Date.now } = {}) {
  if (!signer || signer.external === true || typeof signer.key_id !== 'string' || typeof signer.sign !== 'function') fail('SIGN_NOW_FILE_KEY_REQUIRED');
  if (!db?.raw?.exec) fail('SIGN_NOW_UNAVAILABLE');
  let inTx = false;
  try {
    db.raw.exec('BEGIN IMMEDIATE');
    inTx = true;
    const plan = await buildSignNowPlan(db, principal, selector);
    if (plan.already_attested) {
      db.raw.exec('ROLLBACK');
      inTx = false;
      return plan.existing_result;
    }
    if (plan.snapshot !== expectedSnapshot || plan.digest !== expectedDigest) fail('SIGN_NOW_RACE');
    const signedAt = typeof now === 'function' ? now() : now;
    if (!safeTime(signedAt) || !safeTime(plan.receipt.committed_at_ms) || signedAt < plan.receipt.committed_at_ms) fail('SIGN_NOW_TIMESTAMP_INVALID');
    const key = await one(db, 'SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?', plan.owner_id, signer.key_id);
    if (!key) fail('KEY_UNKNOWN');
    if (key.alg !== ATTESTATION_ALG) fail('SIGN_NOW_FILE_KEY_REQUIRED');
    if (key.revoked_at_ms !== null) fail('KEY_REVOKED');
    if (!safeTime(key.created_at_ms)) fail('SIGN_NOW_TIMESTAMP_INVALID');
    if (signedAt < key.created_at_ms) fail('KEY_NOT_YET_VALID');
    const tip = await chainTip(db, plan.owner_id, plan.collection);
    if (tip.seq !== plan.state.chainTip.seq || tip.chain_hash !== plan.state.chainTip.chain_hash) fail('SIGN_NOW_RACE');
    const prospective = { seq: tip.seq + 1, chain_hash: await computeChainHash(plan.receipt, tip.chain_hash), signed_at_ms: signedAt };
    const rev = await keyRevocationState(db, plan.owner_id, key.key_id, plan.collection);
    if (!keyUsableForAttestation(key, rev.revocation, rev.threshold, prospective)) fail('KEY_REVOKED');
    const attestation = await attachReceiptAttestation(db, { owner_id: plan.owner_id, collection_id: plan.collection,
      request_id: plan.receipt.request_id, key_id: signer.key_id, signer: signer.sign, signed_at_ms: signedAt });
    const receiptAfter = await one(db, 'SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?', plan.owner_id, plan.collection, plan.receipt.request_id);
    if (!receiptAfter || !sameJson(receiptAfter, plan.receipt)) fail('SIGN_NOW_RACE');
    const verified = await verifyFactAttestation(db, plan.owner_id, plan.collection, plan.receipt.fact_id, plan.receipt.version, { requireLatestHead: false });
    if (verified.status !== 'verified' || verified.seq !== attestation.seq || verified.chain_hash !== attestation.chain_hash) fail('SIGN_NOW_VERIFICATION_FAILED');
    db.raw.exec('COMMIT');
    inTx = false;
    return { format: SIGN_NOW_RESULT_FORMAT, status: 'attested', owner_id: plan.owner_id, collection: plan.collection,
      fact_id: plan.receipt.fact_id, version: plan.receipt.version, request_id: plan.receipt.request_id,
      key_id: signer.key_id, seq: attestation.seq, chain_hash: attestation.chain_hash, signed_at_ms: signedAt,
      committed_at_ms: plan.receipt.committed_at_ms, late_attestation: isLateAttestation(plan.receipt, { signed_at_ms: signedAt }),
      new_version_created: false, new_receipt_created: false };
  } catch (error) {
    if (inTx) { try { db.raw.exec('ROLLBACK'); } catch { /* already rolled back */ } }
    throw error;
  }
}

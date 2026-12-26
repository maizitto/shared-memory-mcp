/**
 * Memory Studio owner actions. Inputs arrive already parsed from a form but are checked again here.
 * Every write goes through the same ledger/retention/review paths as the CLI (proposal -> digest approval -> receipt);
 * nothing in this file writes SQL except removing a purged fact's local vectors, exactly as `shared-memory purge` does.
 * Each action returns { ok: true, ... } or { ok: false, code, status, message, field? } with a message that is safe to show.
 */
import { approveAndWrite, authorize, getCollectionCapacity, identifier, isCurrent, proposeFact, MemoryError, MAX_CONTENT, MAX_BATCH_APPROVALS } from '../../src/memory/ledger.mjs';
import { discardProposal, purgeFact } from '../../src/memory/retention.mjs';
import { attachPurgeAttestation } from '../../src/memory/attestation.mjs';
import { listPending, approve, reject, reviseAndApprove, approveShown, confirmFactDirect } from '../review.mjs';
import { assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from '../runtime.mjs';
import { signReceiptsForProposals, resolveSigner } from '../keys.mjs';
import { validatePresenceApprovalOptions } from '../presence-signer.mjs';
import { recordSigningFailure } from '../signing-trace.mjs';
import { purgeUsageForFact } from '../usage.mjs';
import { purgeOutcomesForFact } from '../proposal-outcomes.mjs';
import { importMarkdown } from '../import.mjs';
import { parseMarkdown } from '../markdown.mjs';
import { ollamaEmbeddingProvider, sqliteVectorStore, syncLocalEmbeddings, validateOllamaHost, DEFAULT_OLLAMA_HOST } from '../ollama.mjs';
import { safeEq } from '../web-security.mjs';
import { semanticMode, sharedProvider } from '../embeddings/resolve.mjs';
import { StudioError, failure } from './errors.mjs';
import { lineDiff } from './read-model.mjs';

export { lineDiff as activityDiff };
export const MAX_IMPORT_BYTES = 1024 * 1024;
const MAX_ITEMS = 60;
const DIGEST = /^[0-9a-f]{64}$/;

/** Run an action body and turn any thrown error into the safe failure shape. */
const guarded = (field, body) => async (...args) => {
  try { return await body(...args); } catch (error) { return failure(error, error?.field ?? field); }
};

const normalizeText = value => String(value ?? '').replace(/\r\n?/g, '\n');
function contentOf(value) {
  const text = normalizeText(value).trim();
  if (!text || text.includes('\0') || text.length > MAX_CONTENT) throw new StudioError('INVALID_TEXT', { field: 'content' });
  return text;
}
const optional = value => { const text = String(value ?? '').trim(); return text === '' ? undefined : text; };
function expectedVersion(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{1,9}$/.test(text)) throw new StudioError('INVALID_INPUT', { field: 'expected_version' });
  return Number(text);
}
const head = (db, owner, collection, id) => db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
  LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
  WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(owner, collection, id).first();

/** D5(a): Studio never allows silent unsigned when a local signing key is configured. */
async function requiredSigner(db, principal, options = {}) {
  return resolveSigner(db, {
    keysDir: options.keysDir, owner: principal.owner_id, signer: options.signer,
    passphrase: options.passphrase, allowUnsigned: false, session: options.session
  });
}
const assertSessionActive = options => { if (options?.session?.assertActive) options.session.assertActive(); };

function postCommitSigningError(error, saved = {}) {
  const code = error?.code ?? 'SIGNING_FAILED';
  const where = saved.id ? ` ${saved.id}${saved.version ? ` (v${saved.version})` : ''}` : '';
  const failure = new StudioError('SIGNING_FAILED_AFTER_COMMIT', {
    message: `Saved${where}, but signing failed (${code}); the record is unsigned and is not a pending proposal. No automatic retry was performed.`
  });
  failure.signing_error = code;
  failure.saved = { ...saved, unsigned: true };
  return failure;
}

function withSigning(result, signing, options = {}) {
  const requested = options && (options.signer !== undefined || options.keysDir !== undefined || options.session !== undefined || options.presence !== undefined);
  if (requested) {
    result.signed = signing.signed === true;
    if (signing.signing_warning) result.signing_warning = signing.signing_warning;
  } else {
    Object.defineProperty(result, 'signed', { value: signing.signed === true, enumerable: false, configurable: true });
    if (signing.signing_warning) Object.defineProperty(result, 'signing_warning', { value: signing.signing_warning, enumerable: false, configurable: true });
  }
  return result;
}

async function proposalReceiptExists(db, owner, collection, proposalId) {
  return !!(await db.prepare('SELECT 1 AS ok FROM memory_receipts WHERE owner_id=? AND collection_id=? AND proposal_id=?').bind(owner, collection, proposalId).first());
}
async function proposalAttested(db, owner, collection, proposalId) {
  return !!(await db.prepare(`SELECT 1 AS ok FROM memory_receipts r JOIN memory_receipt_attestations a
    ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
    WHERE r.owner_id=? AND r.collection_id=? AND r.proposal_id=?`).bind(owner, collection, proposalId).first());
}
async function versionAttested(db, owner, collection, factId, version) {
  return !!(await db.prepare(`SELECT 1 AS ok FROM memory_receipts r JOIN memory_receipt_attestations a
    ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
    WHERE r.owner_id=? AND r.collection_id=? AND r.fact_id=? AND r.version=?`).bind(owner, collection, factId, version).first());
}
async function purgeAttested(db, owner, collection, factId) {
  try {
    return !!(await db.prepare('SELECT 1 AS ok FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(owner, collection, factId).first());
  } catch { return false; }
}

/** Propose as the owner's own Studio session, approve at once, and never leave an approved-but-unwritten proposal behind. */
async function proposeAndWrite(db, principal, collection, command, options = {}) {
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const signer = options.signer ?? null;
  const created = await proposeFact(db, assistantPrincipal({ client: 'owner-studio', collections: [collection] }),
    { request_id: crypto.randomUUID(), collection, ...command }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const discardCreated = () => discardProposal(db, principal, { collection, proposal_id: created.proposal_id }).catch(() => {});
  if (usingPresence) {
    // Same single-proposal presence flow as review.approve; never falls back to a generic signer.
    try {
      const outcome = await approve(db, { id: created.proposal_id, collection, digest: created.digest, command: created.command }, principal, { ...options });
      if (outcome !== 'saved') throw new StudioError('VERSION_CONFLICT');
      return { signed: true };
    } catch (error) {
      if (error?.saved) throw postCommitSigningError(error, error.saved);
      if (error?.code === 'VERSION_CONFLICT') await discardCreated();
      throw error;
    }
  }
  const result = await approveAndWrite(db, principal, { collection, items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }] });
  if (!result.written.includes(created.proposal_id)) {
    await discardCreated();
    throw new StudioError('VERSION_CONFLICT');
  }
  let signed = false;
  if (signer) {
    try {
      const out = await signReceiptsForProposals(db, { owner_id: principal.owner_id, collection_id: collection, proposalIds: [created.proposal_id], signer });
      signed = out.length > 0;
      if (!signed) throw new MemoryError('SIGNING_FAILED');
    } catch (error) {
      throw postCommitSigningError(error, { id: command.fact_id, collection, version: (command.expected_version ?? 0) + 1 });
    }
  }
  return { signed };
}

/** Create (expected_version 0) or update a fact. A stale expected_version is VERSION_CONFLICT; nothing is overwritten silently. */
export const saveFactDirect = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const collection = identifier(input.collection), factId = identifier(input.fact_id);
  const [owner] = authorize(principal, collection, 'memory:approve');
  const expected = expectedVersion(input.expected_version);
  const content = contentOf(input.content);
  const source = optional(input.source) ?? 'owner studio';
  if (source.length > 500) throw new StudioError('INVALID_TEXT', { field: 'source' });
  const current = await head(db, owner, collection, factId);
  if (current?.deleted) throw new StudioError('DELETED_ID', { field: 'fact_id' });
  if ((current?.version ?? 0) !== expected) throw new StudioError('VERSION_CONFLICT');
  if (!current) {
    const live = (await db.prepare('SELECT COUNT(*) AS n FROM memory_facts WHERE owner_id=? AND collection_id=? AND deleted=0').bind(owner, collection).first()).n;
    if (live >= await getCollectionCapacity(db, owner, collection)) throw new StudioError('CAPACITY_REACHED');
  }
  const existing = current?.payload_json ? JSON.parse(current.payload_json) : {};
  const command = { fact_id: factId, operation: 'put', expected_version: expected, content, source };
  for (const key of ['observed_at', 'valid_from', 'expires_at']) {
    const value = optional(input[key]);
    if (value !== undefined) command[key] = value;
  }
  let links = input.links;
  if (typeof links === 'string') {
    const raw = links.trim();
    if (!raw) links = undefined;
    else {
      try { links = JSON.parse(raw); }
      catch { throw new StudioError('INVALID_LINKS', { field: 'links' }); }
    }
  }
  if (links !== undefined) command.links = links;
  else if (existing.links !== undefined) command.links = existing.links;
  if (input.witnesses !== undefined) command.witnesses = input.witnesses;
  else if (existing.witnesses !== undefined) command.witnesses = existing.witnesses;
  const signer = usingPresence ? null : await requiredSigner(db, principal, options);
  let signing;
  try { signing = await proposeAndWrite(db, principal, collection, command, usingPresence ? { ...options } : { ...options, signer }); }
  catch (error) {
    if (error instanceof MemoryError && ['INVALID_TIME', 'INVALID_VALIDITY'].includes(error.code)) {
      throw new StudioError(error.code, { field: error.code === 'INVALID_VALIDITY' ? 'expires_at' : 'valid_from' });
    }
    if (error instanceof MemoryError && error.code === 'INVALID_LINKS') throw new StudioError('INVALID_LINKS', { field: 'links' });
    if (error instanceof MemoryError && error.code === 'INVALID_TEXT') throw new StudioError('INVALID_TEXT', { field: 'source' });
    throw error;
  }
  return { ok: true, id: factId, collection, version: expected + 1, signed: signing.signed === true,
    ...(signing.signing_warning && { signing_warning: signing.signing_warning }) };
});

/** Confirm a current fact is still true by saving a new version with today's timestamp and keeping its expiry. */
export const confirmFact = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const collection = identifier(input.collection), factId = identifier(input.fact_id);
  const [owner] = authorize(principal, collection, 'memory:approve');
  const expected = expectedVersion(input.expected_version);
  const current = await head(db, owner, collection, factId);
  if (!current || !current.payload_json) throw new StudioError('NOT_FOUND');
  if (current.deleted) throw new StudioError('DELETED_ID', { field: 'fact_id' });
  if (current.version !== expected) throw new StudioError('VERSION_CONFLICT');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!isCurrent(current, now)) throw new StudioError('NOT_CURRENT');
  const existing = JSON.parse(current.payload_json);
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  const parsedObserved = existing.observed_at ? Date.parse(existing.observed_at) : NaN;
  if (Number.isFinite(parsedObserved) && new Date(parsedObserved).toISOString().slice(0, 10) === todayUtc) {
    return withSigning({ ok: true, id: factId, collection, version: current.version, expires_at: existing.expires_at ?? null, unchanged: true }, { signed: false }, options);
  }
  const signer = usingPresence ? null : await requiredSigner(db, principal, options);
  let result;
  try {
    result = await confirmFactDirect(db, { collection, fact_id: factId, expected_version: expected }, principal,
      usingPresence ? { ...options } : { ...options, signer });
  } catch (error) {
    if (error?.saved) throw postCommitSigningError(error, error.saved);
    throw error;
  }
  if (result.unchanged) {
    return withSigning({ ok: true, id: result.id, collection: result.collection, version: result.version, expires_at: result.expires_at ?? null, unchanged: true }, { signed: false }, options);
  }
  const attested = (usingPresence || signer) ? await versionAttested(db, owner, collection, factId, result.version) : false;
  if ((usingPresence || signer) && !attested) throw postCommitSigningError(new MemoryError('SIGNING_FAILED'), { id: factId, collection, version: result.version });
  return { ok: true, id: result.id, collection: result.collection, version: result.version, expires_at: result.expires_at ?? null, unchanged: false, signed: attested };
});

export const deleteFactDirect = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const collection = identifier(input.collection), factId = identifier(input.fact_id);
  const [owner] = authorize(principal, collection, 'memory:approve');
  const expected = expectedVersion(input.expected_version);
  const current = await head(db, owner, collection, factId);
  if (!current) throw new StudioError('NOT_FOUND');
  if (current.deleted) throw new StudioError('DELETED_ID');
  if (current.version !== expected) throw new StudioError('VERSION_CONFLICT');
  const signer = usingPresence ? null : await requiredSigner(db, principal, options);
  const signing = await proposeAndWrite(db, principal, collection, { fact_id: factId, operation: 'delete', expected_version: expected }, usingPresence ? { ...options } : { ...options, signer });
  return { ok: true, id: factId, collection, version: expected + 1, signed: signing.signed === true };
});

/** Second step of a purge. The first step (preview) writes nothing. Also removes local vectors, as `shared-memory purge` does. */
export const purgeFactDirect = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  if (options.presence !== undefined) throw new StudioError('PRESENCE_FLOW_UNSUPPORTED');
  if (input.confirm !== 'permanent') throw new StudioError('INVALID_INPUT', { field: 'confirm' });
  const collection = identifier(input.collection), factId = identifier(input.fact_id);
  const [owner] = authorize(principal, collection, 'memory:purge');
  const expected = expectedVersion(input.expected_version);
  const current = await head(db, owner, collection, factId);
  if (!current) throw new StudioError('NOT_FOUND');
  if (current.version !== expected) throw new StudioError('VERSION_CONFLICT');
  const alreadyAttested = await purgeAttested(db, owner, collection, factId);
  // D5(a): fail before the irreversible purge when a local signer is configured but unusable.
  const signer = alreadyAttested ? null : await requiredSigner(db, principal, options);
  const result = await purgeFact(db, principal, { collection, fact_id: factId });
  await db.prepare('DELETE FROM local_memory_vectors WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId).run();
  try { await purgeUsageForFact(db, { owner_id: owner, collection_id: collection, fact_id: factId }); } catch { /* best effort */ }
  try { await purgeOutcomesForFact(db, { owner_id: owner, collection_id: collection, fact_id: factId }); } catch { /* best effort */ }
  let signed = alreadyAttested;
  // Also retry after an already_purged result when the signed purge event is still missing.
  if (!alreadyAttested && signer) {
    try {
      await attachPurgeAttestation(db, { owner_id: owner, collection_id: collection, fact_id: factId, key_id: signer.key_id, signer: signer.sign });
      signed = true;
    } catch (error) {
      if (error?.code === 'ALREADY_ATTESTED') signed = true;
      else {
        await recordSigningFailure(db, { owner_id: owner, collection_id: collection, kind: 'purge', reference: factId, reason_code: error?.code ?? 'SIGNING_FAILED' });
        throw postCommitSigningError(error, { id: factId, collection });
      }
    }
  }
  return withSigning({ ok: true, id: factId, collection, already_purged: result.already_purged }, { signed }, options);
});

async function findPending(db, principal, collection, proposalId) {
  identifier(collection);
  authorize(principal, collection, 'memory:approve');
  identifier(proposalId);
  return (await listPending(db, { ...principal, collections: [collection] })).find(p => p.id === proposalId && p.collection === collection) ?? null;
}
const digestOf = value => {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new StudioError('INVALID_DIGEST', { field: 'expected_digest' });
  return value;
};

export const inboxApprove = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const digest = digestOf(input.expected_digest);
  const p = await findPending(db, principal, input.collection, input.proposal_id);
  if (!p || p.problem) throw new StudioError('PROPOSAL_UNAVAILABLE');
  if (!safeEq(p.digest, digest)) throw new StudioError('DIGEST_MISMATCH');
  const signer = usingPresence ? null : await requiredSigner(db, principal, options);
  let outcome;
  try {
    outcome = await approve(db, p, principal, usingPresence ? { ...options } : { ...options, signer });
  } catch (error) {
    // Another writer may already have decided this proposal while the helper
    // was open. A receipt existing is not proof that this request committed it.
    if (usingPresence ? Boolean(error?.saved) : await proposalReceiptExists(db, principal.owner_id, p.collection, p.id)) {
      throw postCommitSigningError(error, { id: p.command?.fact_id ?? p.id, collection: p.collection, version: (p.command?.expected_version ?? 0) + 1 });
    }
    throw error;
  }
  if (outcome === 'saved') {
    const signed = await proposalAttested(db, principal.owner_id, p.collection, p.id);
    if ((usingPresence || signer) && !signed) throw postCommitSigningError(new MemoryError('SIGNING_FAILED'), { id: p.command?.fact_id ?? p.id, collection: p.collection, version: (p.command?.expected_version ?? 0) + 1 });
    const out = withSigning({ ok: true, outcome: 'saved' }, { signed }, options);
    Object.defineProperty(out, 'fact', { value: { collection: p.collection, id: p.command.fact_id }, enumerable: false, configurable: true });
    Object.defineProperty(out, 'operation', { value: p.command.operation, enumerable: false, configurable: true });
    return out;
  }
  if (outcome.startsWith('approved but not written')) {
    return withSigning({ ok: true, outcome: 'approved_not_written' }, { signed: false }, options);
  }
  throw new StudioError('PROPOSAL_UNAVAILABLE');
});

export const inboxEdit = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  if (options.presence !== undefined) throw new StudioError('PRESENCE_FLOW_UNSUPPORTED');
  const digest = digestOf(input.expected_digest);
  const content = contentOf(input.content);
  const p = await findPending(db, principal, input.collection, input.proposal_id);
  if (!p || p.problem || p.command.operation !== 'put') throw new StudioError('PROPOSAL_UNAVAILABLE');
  if (!safeEq(p.digest, digest)) throw new StudioError('DIGEST_MISMATCH');
  const signer = await requiredSigner(db, principal, options);
  const expectedVersion = p.command.expected_version + 1;
  let outcome;
  try {
    outcome = await reviseAndApprove(db, p, content, principal, { ...options, signer });
  } catch (error) {
    if (await db.prepare(`SELECT 1 AS ok FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?`)
      .bind(principal.owner_id, p.collection, p.command.fact_id, expectedVersion).first()) {
      throw postCommitSigningError(error, { id: p.command.fact_id, collection: p.collection, version: expectedVersion });
    }
    throw error;
  }
  if (outcome === 'saved' || outcome === 'edited and saved') {
    const signed = await versionAttested(db, principal.owner_id, p.collection, p.command.fact_id, expectedVersion);
    if (signer && !signed) throw postCommitSigningError(new MemoryError('SIGNING_FAILED'), { id: p.command.fact_id, collection: p.collection, version: expectedVersion });
    const out = withSigning({ ok: true, outcome: outcome === 'saved' ? 'saved' : 'edited' }, { signed }, options);
    Object.defineProperty(out, 'fact', { value: { collection: p.collection, id: p.command.fact_id }, enumerable: false, configurable: true });
    return out;
  }
  throw new StudioError('VERSION_CONFLICT');
});

export const inboxReject = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  const p = await findPending(db, principal, input.collection, input.proposal_id);
  if (!p) return { ok: true, outcome: 'already_handled' };
  const outcome = (await reject(db, p, principal, { reason: input.reason })) === 'rejected' ? 'rejected' : 'already_handled';
  const out = { ok: true, outcome };
  if (outcome === 'rejected') {
    Object.defineProperty(out, 'fact', { value: { collection: p.collection, id: p.command.fact_id }, enumerable: false, configurable: true });
  }
  return out;
});

/** `items` is exactly the list of `id:digest` strings that were shown (at most 60). Anything else is skipped, never approved. */
export const inboxApproveAll = guarded(undefined, async (db, principal, input, options = {}) => {
  assertSessionActive(options);
  if (options.presence !== undefined) throw new StudioError('PRESENCE_FLOW_UNSUPPORTED');
  const collection = identifier(input.collection);
  authorize(principal, collection, 'memory:approve');
  const raw = Array.isArray(input.items) ? input.items : [];
  if (!raw.length || raw.length > MAX_ITEMS || raw.length > MAX_BATCH_APPROVALS * 2) throw new StudioError('INVALID_ARGUMENTS', { field: 'item' });
  const shown = new Set();
  for (const item of raw) {
    const [id, digest, extra] = String(item).split(':');
    if (extra !== undefined || !id || !DIGEST.test(digest ?? '')) throw new StudioError('INVALID_ARGUMENTS', { field: 'item' });
    shown.add(`${id}:${digest}`);
  }
  const pending = await listPending(db, { ...principal, collections: [collection] });
  const matched = pending.filter(p => p.collection === collection && !p.problem && p.command?.operation === 'put' && shown.has(`${p.id}:${p.digest}`));
  const signer = await requiredSigner(db, principal, options);
  let out;
  try { out = await approveShown(db, matched, principal, { ...options, signer }); }
  catch (error) {
    if (error?.saved || error?.saved_written) {
      const savedCount = (error.saved_written ?? error.saved?.proposal_ids ?? []).length;
      throw postCommitSigningError(error, { collection, id: `${savedCount} ${savedCount === 1 ? 'proposal' : 'proposals'}` });
    }
    throw error;
  }
  let signed = signer ? out.written.length > 0 : false;
  for (const id of out.written) {
    if (signer && !await proposalAttested(db, principal.owner_id, collection, id)) { signed = false; break; }
  }
  if (signer && !signed && out.written.length) {
    throw postCommitSigningError(new MemoryError('SIGNING_FAILED'), { collection });
  }
  return withSigning({ ok: true, written: out.written.length, approved_not_written: out.approved_not_written.length,
    skipped: shown.size - matched.length + out.skipped.length }, { signed }, options);
});

function importName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 120);
  return name || 'pasted.md';
}
function importText(value) {
  const text = String(value ?? '');
  if (!text.trim()) throw new StudioError('INVALID_INPUT', { field: 'text' });
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) throw new StudioError('PAYLOAD_TOO_LARGE', { field: 'text' });
  return text;
}

/** Parse only. Writes nothing. */
export const importPreview = guarded(undefined, async (db, principal, input) => {
  const collection = identifier(input.collection);
  authorize(principal, collection, 'memory:read');
  const name = importName(input.name), { items, skipped } = parseMarkdown(importText(input.text), name);
  return { ok: true, collection, name, items, skipped };
});

/** Creates pending proposals only (the importer holds no approval). */
export const importPropose = guarded(undefined, async (db, principal, input) => {
  if (input.confirm !== 'propose') throw new StudioError('INVALID_INPUT', { field: 'confirm' });
  const collection = identifier(input.collection);
  authorize(principal, collection, 'memory:read');
  const result = await importMarkdown(db, importText(input.text), { name: importName(input.name), collection });
  return { ok: true, collection, proposed: result.proposed, already_known: result.already_known, skipped: result.skipped.length };
});

const modelName = value => {
  const model = String(value ?? '').trim();
  if (!model || model.length > 80 || /\s/.test(model)) throw new StudioError('OLLAMA_INVALID');
  return model;
};
function checkedHost(options) {
  try { return validateOllamaHost(options.ollamaHost ?? DEFAULT_OLLAMA_HOST, { allowRemote: Boolean(options.allowRemoteOllama) }); }
  catch { throw new StudioError('OLLAMA_INVALID'); }
}

/** Reads /api/tags only. No memory text is sent anywhere. */
export const probeOllama = guarded(undefined, async (db, principal, options = {}) => {
  const model = modelName(options.ollamaModel), host = checkedHost(options);
  let tags;
  try {
    const res = await (options.fetchImpl ?? fetch)(`${host}/api/tags`, { redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 5000) });
    if (!res.ok) throw new Error('status');
    tags = await res.json();
  } catch { throw new StudioError('OLLAMA_UNAVAILABLE'); }
  const names = (Array.isArray(tags?.models) ? tags.models : []).map(m => String(m?.name ?? m?.model ?? '')).filter(Boolean).slice(0, 50);
  return { ok: true, models: names, model_present: names.some(n => n === model || n === `${model}:latest`) };
});

/** Rebuilds derived local vectors. Facts and lexical search are not touched. */
export const reindexOllama = guarded(undefined, async (db, principal, options = {}) => {
  const model = modelName(options.ollamaModel), host = checkedHost(options);
  let embedding;
  try { embedding = ollamaEmbeddingProvider({ model, host, allowRemote: Boolean(options.allowRemoteOllama), fetchImpl: options.fetchImpl }); }
  catch { throw new StudioError('OLLAMA_INVALID'); }
  return rebuild(db, principal, options, embedding, 'OLLAMA_UNAVAILABLE');
});

/** The same rebuild with the built-in model, when this database has it on. */
export const reindexBuiltin = guarded(undefined, async (db, principal, options = {}) => {
  const { ollamaModel, builtin, modelsDir } = options;
  // The same precedence as search: --ollama <model> and --ollama '' both rule the built-in model out.
  if (semanticMode(db, { ollamaModel, builtin, modelsDir }) !== 'builtin') throw new StudioError('EMBEDDINGS_UNAVAILABLE');
  return rebuild(db, principal, options, sharedProvider(options.modelsDir), 'EMBEDDINGS_UNAVAILABLE');
});

async function rebuild(db, principal, options, embedding, failure) {
  const vectors = sqliteVectorStore(db);
  let indexed = 0, failed = false;
  for (const collection of options.collections ?? principal.collections) {
    authorize(principal, collection, 'memory:read');
    let res;
    try { res = await syncLocalEmbeddings(db, { embedding, vectors, owner_id: principal.owner_id, collections: [collection], force: true }); }
    catch { throw new StudioError(failure); }
    indexed += res.indexed;
    if (res.status !== 'ok') failed = true;
    if (res.unavailable) break;
  }
  if (failed) throw new StudioError(failure);
  return { ok: true, indexed };
}

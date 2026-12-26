/** Owner review in a terminal: list what assistants proposed, show it exactly, approve by digest or reject. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { approveAndWrite, authorize, identifier, isCurrent, proposeFact, MemoryError, MAX_BATCH_APPROVALS } from '../src/memory/ledger.mjs';
import { discardProposal } from '../src/memory/retention.mjs';
import { findProposalConflicts, loadCurrentRowsForCollections } from '../src/memory/trust.mjs';
import { ownerPrincipal, assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';
import { DEFAULT_COLLECTION } from './db.mjs';
import { signReceiptsForProposals, resolveSigner } from './keys.mjs';
import { approveWithPresence, validatePresenceApprovalOptions } from './presence-signer.mjs';
import { normalizeReason, recordProposalOutcome } from './proposal-outcomes.mjs';

const withUnsignedTrace = (principal, options) => options?.unsigned === true
  ? { ...principal, subject: `${principal.subject}:unsigned` } : principal;
const approvalSigner = (db, principal, options = {}) => resolveSigner(db, {
  keysDir: options.keysDir, owner: principal.owner_id, signer: options.signer,
  passphrase: options.passphrase, allowUnsigned: options.unsigned === true, session: options.session
});
const markSavedError = (error, saved) => {
  const failure = error instanceof MemoryError ? error : new MemoryError('SIGNING_FAILED');
  failure.saved = saved;
  return failure;
};
const signWritten = async (db, principal, collection, ids, options, saved = null) => {
  if (!options.signer || !ids.length) return undefined;
  try { return await signReceiptsForProposals(db, { owner_id: principal.owner_id, collection_id: collection, proposalIds: ids, signer: options.signer }); }
  catch (error) {
    throw markSavedError(error, saved ?? (ids.length === 1 ? { collection, unsigned: true, proposal_ids: [...ids] } : { collection, unsigned: true, proposal_ids: [...ids] }));
  }
};

/**
 * Proposal text comes from an assistant. Terminal control sequences could redraw the screen and show
 * something other than what will be saved, so every control and bidirectional-override character is replaced.
 */
export function sanitize(text) {
  return String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '�');
}

export const PENDING_LIMIT = 200;

export async function listPending(db, principal = ownerPrincipal(), now = Date.now()) {
  const rows = (await db.prepare(`SELECT p.id,p.collection_id,p.digest,p.payload_json,p.creator,p.created_at_ms,p.expires_at_ms,
    f.version AS head_version,f.deleted AS head_deleted,v.payload_json AS head_payload
    FROM memory_proposals p
    LEFT JOIN memory_facts f ON f.owner_id=p.owner_id AND f.collection_id=p.collection_id AND f.id=p.fact_id
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE p.owner_id=? AND p.collection_id IN (SELECT value FROM json_each(?)) AND p.status='pending' AND p.expires_at_ms>?
    ORDER BY p.created_at_ms,p.id LIMIT ${PENDING_LIMIT}`).bind(principal.owner_id, JSON.stringify(principal.collections), now).all()).results ?? [];
  const rowsByCollection = await loadCurrentRowsForCollections(db, principal.owner_id, principal.collections, { now });
  return rows.map(row => {
    const command = JSON.parse(row.payload_json);
    const current = row.head_payload ? JSON.parse(row.head_payload) : null;
    const expected = command.expected_version;
    let problem = null;
    if (row.head_deleted) problem = 'this ID was deleted and cannot be rewritten';
    else if (expected !== (row.head_version ?? 0)) problem = `starts from version ${expected}, but the current version is ${row.head_version ?? 0}`;
    else if (command.operation === 'delete' && row.head_version === null) problem = 'there is no fact to delete';
    const explicit_conflicts = command.operation === 'put' ? findProposalConflicts(command, rowsByCollection.get(row.collection_id) ?? [], { now }) : [];
    return { id: row.id, collection: row.collection_id, digest: row.digest, command, current, creator: row.creator,
      created_at_ms: row.created_at_ms, expires_at_ms: row.expires_at_ms, problem, explicit_conflicts };
  });
}

const formatEvidenceValue = value => sanitize(typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

/** Render declared links and witnesses in the terminal preview before the digest. */
export function evidenceLines(command) {
  const lines = [];
  if (command && command.links !== undefined) {
    lines.push('', 'links:');
    if (Array.isArray(command.links) && command.links.length) {
      for (const link of command.links) lines.push(`  ${sanitize(link?.type)} -> ${sanitize(link?.target_id)}`);
    } else lines.push('  (none)');
  }
  if (command && command.witnesses !== undefined) {
    lines.push('', 'witnesses:');
    if (Array.isArray(command.witnesses) && command.witnesses.length) {
      for (const witness of command.witnesses) {
        const fields = Object.entries(witness ?? {}).filter(([key]) => key !== 'kind')
          .map(([key, value]) => `${sanitize(key)}=${formatEvidenceValue(value)}`).join(' ');
        lines.push(`  ${sanitize(witness?.kind)}${fields ? ' ' + fields : ''}`);
      }
    } else lines.push('  (none)');
  }
  return lines;
}

export function describe(proposal) {
  const { command, current } = proposal;
  const lines = [];
  lines.push(`${command.operation === 'delete' ? 'DELETE' : (command.expected_version === 0 ? 'NEW FACT' : 'CHANGE FACT')}  ${sanitize(command.fact_id)}  (collection ${sanitize(proposal.collection)})`);
  lines.push(`proposed by ${sanitize(proposal.creator)} on ${new Date(proposal.created_at_ms).toISOString()}`);
  if (command.operation === 'put') {
    lines.push(`source: ${sanitize(command.source)}`);
    lines.push(`valid from ${sanitize(command.valid_from)}${command.expires_at ? ' until ' + sanitize(command.expires_at) : ''}`);
    if (current) lines.push('', `current (version ${command.expected_version}):`, indent(sanitize(current.content)));
    lines.push('', current ? 'proposed:' : 'text:', indent(sanitize(command.content)));
  } else if (current) lines.push('', `fact now (version ${command.expected_version}):`, indent(sanitize(current.content)));
  lines.push(...evidenceLines(command));
  if (Array.isArray(proposal.explicit_conflicts) && proposal.explicit_conflicts.length) {
    lines.push('', 'explicit conflicts if approved (advisory; the fact is not changed until approval):');
    for (const conflict of proposal.explicit_conflicts) {
      lines.push(`  ${sanitize(conflict.type)} ${sanitize(conflict.direction)} ${sanitize(conflict.target_id)} (v${conflict.target_version ?? '?'})`);
    }
  }
  lines.push('', `digest ${proposal.digest.slice(0, 12)}`);
  if (proposal.problem) lines.push(`CANNOT BE APPLIED: ${proposal.problem}`);
  return lines.join('\n');
}
const indent = text => text.split('\n').map(line => '  | ' + line).join('\n');

/** Approving saves the fact in the same step. The digest binds exactly what the owner saw. */
export async function approve(db, proposal, principal = ownerPrincipal(), options = {}) {
  // Opt-in presence flow: authorize(P,D) before approve/commit, then sign(R,E) on the same helper process.
  // It never resolves or falls back to the generic signer/keysDir/unsigned path.
  if (options.presence !== undefined) return await approveWithPresence(db, proposal, principal, options);
  // D5(a): resolve/validate the local signer before any approval/receipt mutation.
  const signer = await approvalSigner(db, principal, options);
  const activePrincipal = withUnsignedTrace(principal, options);
  const signingOptions = { ...options, signer };
  // D10: never sign an already-committed receipt from a stale proposal object or a batch list without re-review.
  const result = await approveAndWrite(db, activePrincipal, { collection: proposal.collection, items: [{ proposal_id: proposal.id, expected_digest: proposal.digest }] });
  if (result.written.includes(proposal.id)) {
    await signWritten(db, principal, proposal.collection, [proposal.id], signingOptions,
      { id: proposal.command.fact_id, collection: proposal.collection, version: (proposal.command.expected_version ?? 0) + 1, unsigned: true });
    return 'saved';
  }
  if (result.approved_not_written.includes(proposal.id)) return 'approved but not written (the fact changed meanwhile; the assistant must propose again)';
  return 'skipped (expired, changed or already decided)';
}

export async function reject(db, proposal, principal = ownerPrincipal(), { reason } = {}) {
  const normalizedReason = normalizeReason(reason);
  try { await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id }); }
  catch (error) { if (error instanceof MemoryError) return 'skipped (already decided)'; throw error; }
  if (!proposal.problem || normalizedReason !== null) {
    await recordProposalOutcome(db, {
      owner_id: principal.owner_id,
      collection_id: proposal.collection,
      proposal_id: proposal.id,
      command: proposal.command,
      outcome: 'rejected',
      reason: normalizedReason
    });
  }
  return 'rejected';
}

export const normalizeLineBreaks = text => String(text).replace(/\r\n?/g, '\n');
// Edit boxes and editors rewrite line breaks and outer whitespace, so those differences alone are not an edit.
const untouched = (submitted, proposed) => typeof submitted === 'string' && normalizeLineBreaks(submitted).trim() === normalizeLineBreaks(proposed).trim();

/** Re-propose a pending put with owner-edited text, approve it immediately, and discard the original proposal. */
export async function reviseAndApprove(db, proposal, content, principal = ownerPrincipal(), options = {}) {
  if (proposal.command.operation !== 'put') throw new MemoryError('INVALID_COMMAND');
  if (untouched(content, proposal.command.content) && options.links === undefined && options.witnesses === undefined) {
    return await approve(db, proposal, principal, options);
  }
  if (options.presence !== undefined) throw new MemoryError('PRESENCE_FLOW_UNSUPPORTED');
  const signer = await approvalSigner(db, principal, options);
  const activePrincipal = withUnsignedTrace(principal, options);
  const signingOptions = { ...options, signer };
  const created = await proposeFact(db, assistantPrincipal({ client: `owner-edit${options.unsigned === true ? ':unsigned' : ''}`, collections: [proposal.collection] }), {
    request_id: crypto.randomUUID(),
    collection: proposal.collection,
    fact_id: proposal.command.fact_id,
    operation: 'put',
    expected_version: proposal.command.expected_version,
    content,
    source: proposal.command.source,
    observed_at: proposal.command.observed_at,
    valid_from: proposal.command.valid_from,
    expires_at: proposal.command.expires_at,
    ...((options.links !== undefined ? options.links : proposal.command.links) !== undefined && { links: options.links !== undefined ? options.links : proposal.command.links }),
    ...((options.witnesses !== undefined ? options.witnesses : proposal.command.witnesses) !== undefined && { witnesses: options.witnesses !== undefined ? options.witnesses : proposal.command.witnesses })
  }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const result = await approveAndWrite(db, activePrincipal, {
    collection: proposal.collection,
    items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }]
  });
  if (!result.written.includes(created.proposal_id)) {
    // Only the proposal made here: the assistant's original stays waiting for a new decision.
    if (created.proposal_id !== proposal.id) await discardProposal(db, principal, { collection: proposal.collection, proposal_id: created.proposal_id }).catch(() => {});
    return 'skipped (the fact changed meanwhile; review again)';
  }
  let signingError = null;
  try {
    await signWritten(db, principal, proposal.collection, [created.proposal_id], signingOptions,
      { id: proposal.command.fact_id, collection: proposal.collection, version: proposal.command.expected_version + 1, unsigned: true });
  } catch (error) { signingError = error; }
  // Discard the superseded original even when signing the new version failed, so no duplicate stays pending.
  if (created.proposal_id !== proposal.id) {
    let discarded = false;
    try {
      await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id });
      discarded = true;
    } catch { /* already decided or unavailable */ }
    if (discarded) {
      await recordProposalOutcome(db, {
        owner_id: principal.owner_id,
        collection_id: proposal.collection,
        proposal_id: proposal.id,
        command: proposal.command,
        outcome: 'edited',
        saved_version: proposal.command.expected_version + 1
      });
    }
  }
  if (signingError) throw signingError;
  return 'edited and saved';
}

/** Read all saved versions of a fact in chronological order (newest last). */
export async function factHistory(db, { collection = DEFAULT_COLLECTION, fact_id }, principal = ownerPrincipal({ collections: [collection] })) {
  const [owner, col] = authorize(principal, collection, 'memory:read');
  identifier(fact_id);
  const head = await db.prepare('SELECT version, deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').bind(owner, col, fact_id).first();
  if (!head) throw new MemoryError('NOT_FOUND');
  const rows = (await db.prepare('SELECT version, operation, payload_json, actor, recorded_at_ms FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? ORDER BY version ASC')
    .bind(owner, col, fact_id).all()).results ?? [];
  if (!rows.length) throw new MemoryError('NOT_FOUND');
  return {
    id: fact_id,
    collection: col,
    current_version: head.version,
    deleted: !!head.deleted,
    versions: rows.map(row => {
      const payload = JSON.parse(row.payload_json);
      return {
        version: row.version,
        operation: row.operation,
        content: payload.content ?? null,
        source: payload.source ?? null,
        observed_at: payload.observed_at ?? null,
        valid_from: payload.valid_from ?? null,
        expires_at: payload.expires_at ?? null,
        actor: row.actor,
        recorded_at_utc: new Date(row.recorded_at_ms).toISOString()
      };
    })
  };
}

/** Directly write or update a fact from the owner's terminal (propose + immediate approval in one step). */
export async function setFactDirect(db, { collection = DEFAULT_COLLECTION, fact_id, content, source = 'owner terminal', observed_at, valid_from, expires_at, expected_version, links, witnesses }, principal = ownerPrincipal({ collections: [collection] }), options = {}) {
  const usingPresence = options.presence !== undefined;
  if (usingPresence) validatePresenceApprovalOptions(options);
  const [owner, col] = authorize(principal, collection, 'memory:approve');
  identifier(fact_id);
  // D5(a): preflight signer before proposing or approving anything. Presence mode never uses the generic signer.
  const signer = usingPresence ? null : await approvalSigner(db, principal, options);
  const activePrincipal = withUnsignedTrace(principal, options);
  const signingOptions = { ...options, signer };
  const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(owner, col, fact_id).first();
  if (head?.deleted) throw new MemoryError('DELETED_ID');
  const currentVersion = head?.version ?? 0;
  if (expected_version !== undefined && expected_version !== currentVersion) throw new MemoryError('VERSION_CONFLICT');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const existing = head?.payload_json ? JSON.parse(head.payload_json) : {};
  const nextLinks = links !== undefined ? links : existing.links;
  const nextWitnesses = witnesses !== undefined ? witnesses : existing.witnesses;
  let nextExpiresAt;
  if (expires_at !== undefined) nextExpiresAt = expires_at;
  else if (typeof existing.expires_at === 'string') nextExpiresAt = Date.parse(existing.expires_at) > now ? existing.expires_at : null;
  const created = await proposeFact(db, assistantPrincipal({ client: `owner-cli${options.unsigned === true ? ':unsigned' : ''}`, collections: [col] }), {
    request_id: crypto.randomUUID(), collection: col, fact_id, operation: 'put', expected_version: currentVersion, content, source,
    ...(observed_at !== undefined && { observed_at }),
    ...(valid_from !== undefined && { valid_from }),
    ...(nextExpiresAt !== undefined && { expires_at: nextExpiresAt }),
    ...(nextLinks !== undefined && { links: nextLinks }),
    ...(nextWitnesses !== undefined && { witnesses: nextWitnesses })
  }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const savedExpiresAt = created.command.expires_at ?? null;
  // Nobody reviews this proposal later, so it must not outlive a lost race. A consumed (committed) one is never removed.
  const discardCreated = () => discardProposal(db, principal, { collection: col, proposal_id: created.proposal_id }).catch(() => {});
  if (usingPresence) {
    let outcome;
    try { outcome = await approve(db, { id: created.proposal_id, collection: col, digest: created.digest, command: created.command }, principal, { ...options }); }
    catch (error) {
      if (error?.code === 'VERSION_CONFLICT' && !error.saved) await discardCreated();
      throw error;
    }
    if (outcome === 'saved') return { id: fact_id, collection: col, version: currentVersion + 1, expires_at: savedExpiresAt };
    await discardCreated();
    throw new MemoryError('VERSION_CONFLICT');
  }
  const result = await approveAndWrite(db, activePrincipal, {
    collection: col, items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }]
  });
  if (!result.written.includes(created.proposal_id)) {
    await discardCreated();
    throw new MemoryError('VERSION_CONFLICT');
  }
  await signWritten(db, activePrincipal, col, [created.proposal_id], signingOptions,
    { id: fact_id, collection: col, version: currentVersion + 1, unsigned: true });
  return { id: fact_id, collection: col, version: currentVersion + 1, expires_at: savedExpiresAt };
}

/**
 * Confirm that a current fact is still true by saving a new version with observed_at = now
 * and keeping content, source, valid_from, expires_at, links and witnesses unchanged.
 */
export async function confirmFactDirect(db, { collection = DEFAULT_COLLECTION, fact_id, expected_version }, principal = ownerPrincipal({ collections: [collection] }), options = {}) {
  const [owner, col] = authorize(principal, collection, 'memory:approve');
  identifier(fact_id);
  const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(owner, col, fact_id).first();
  if (!head || !head.payload_json) throw new MemoryError('NOT_FOUND');
  if (head.deleted) throw new MemoryError('DELETED_ID');
  if (expected_version !== undefined && expected_version !== head.version) throw new MemoryError('VERSION_CONFLICT');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!isCurrent(head, now)) throw new MemoryError('NOT_CURRENT');
  const existing = JSON.parse(head.payload_json);
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  const parsedObserved = existing.observed_at ? Date.parse(existing.observed_at) : NaN;
  if (Number.isFinite(parsedObserved) && new Date(parsedObserved).toISOString().slice(0, 10) === todayUtc) {
    return { id: fact_id, collection: col, version: head.version, expires_at: existing.expires_at ?? null, unchanged: true };
  }
  return await setFactDirect(db, {
    collection: col,
    fact_id,
    expected_version: head.version,
    content: existing.content,
    source: existing.source,
    observed_at: new Date(now).toISOString(),
    valid_from: existing.valid_from,
    expires_at: existing.expires_at ?? null,
    ...(existing.links !== undefined && { links: existing.links }),
    ...(existing.witnesses !== undefined && { witnesses: existing.witnesses })
  }, principal, options);
}

/** Open $VISUAL/$EDITOR on a private temp file for multi-line editing. */
export async function editWithEditor(initialText, { editor = process.env.VISUAL || process.env.EDITOR || '' } = {}) {
  const cmd = String(editor).trim();
  if (!cmd) return null;
  const parts = cmd.match(/"[^"]*"|'[^']*'|\S+/g)?.map(p => p.replace(/^(['"])(.*)\1$/, '$2')) ?? [];
  if (!parts.length) return null;
  const dir = mkdtempSync(join(tmpdir(), 'sm-edit-'));
  const file = join(dir, 'fact.md');
  try {
    writeFileSync(file, String(initialText ?? '') + '\n', { mode: 0o600 });
    // B3: never pass passphrases or sync tokens to the external editor (other env stays as the user configured it).
    const env = { ...process.env };
    delete env.SHARED_MEMORY_KEY_PASSPHRASE;
    delete env.SHARED_MEMORY_SYNC_TOKEN;
    const run = spawnSync(parts[0], [...parts.slice(1), file], { stdio: 'inherit', env });
    if (run.error || run.status !== 0) return null;
    return readFileSync(file, 'utf8').trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Approve a list of proposals the owner was just shown in full. Each item carries its own digest, so a proposal
 * that changed after it was listed is skipped, never approved. Never pass proposals that were not displayed.
 */
export async function approveShown(db, shown, principal = ownerPrincipal(), options = {}) {
  if (options.presence !== undefined) throw new MemoryError('PRESENCE_FLOW_UNSUPPORTED');
  const total = { written: [], approved_not_written: [], skipped: [] };
  const eligible = shown.filter(p => !p.problem);
  if (!eligible.length) return total;
  const signer = await approvalSigner(db, principal, options);
  const activePrincipal = withUnsignedTrace(principal, options);
  const signingOptions = { ...options, signer };
  const byCollection = Map.groupBy(eligible, p => p.collection);
  for (const [collection, list] of byCollection) {
    for (let at = 0; at < list.length; at += MAX_BATCH_APPROVALS) {
      const chunk = list.slice(at, at + MAX_BATCH_APPROVALS);
      const result = await approveAndWrite(db, activePrincipal, { collection, items: chunk.map(p => ({ proposal_id: p.id, expected_digest: p.digest })) });
      try {
        await signWritten(db, principal, collection, result.written, signingOptions,
          { collection, proposal_ids: [...result.written], unsigned: true });
      } catch (error) {
        error.saved_written = [...total.written, ...result.written];
        throw error;
      }
      for (const key of Object.keys(total)) total[key].push(...result[key]);
    }
  }
  return total;
}

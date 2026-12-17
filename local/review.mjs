/** Owner review in a terminal: list what assistants proposed, show it exactly, approve by digest or reject. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { approveAndWrite, authorize, identifier, proposeFact, MemoryError, MAX_BATCH_APPROVALS } from '../src/memory/ledger.mjs';
import { discardProposal } from '../src/memory/retention.mjs';
import { ownerPrincipal, assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';
import { DEFAULT_COLLECTION } from './db.mjs';
import { signReceiptsForProposals } from './keys.mjs';

const signWritten = (db, principal, collection, ids, options) =>
  options.signer && ids.length ? signReceiptsForProposals(db, { owner_id: principal.owner_id, collection_id: collection, proposalIds: ids, signer: options.signer }) : undefined;

/**
 * Proposal text comes from an assistant. Terminal control sequences could redraw the screen and show
 * something other than what will be saved, so every control and bidirectional-override character is replaced.
 */
export function sanitize(text) {
  return String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '�');
}

export async function listPending(db, principal = ownerPrincipal(), now = Date.now()) {
  const rows = (await db.prepare(`SELECT p.id,p.collection_id,p.digest,p.payload_json,p.creator,p.created_at_ms,p.expires_at_ms,
    f.version AS head_version,f.deleted AS head_deleted,v.payload_json AS head_payload
    FROM memory_proposals p
    LEFT JOIN memory_facts f ON f.owner_id=p.owner_id AND f.collection_id=p.collection_id AND f.id=p.fact_id
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE p.owner_id=? AND p.collection_id IN (SELECT value FROM json_each(?)) AND p.status='pending' AND p.expires_at_ms>?
    ORDER BY p.created_at_ms,p.id LIMIT 200`).bind(principal.owner_id, JSON.stringify(principal.collections), now).all()).results ?? [];
  return rows.map(row => {
    const command = JSON.parse(row.payload_json);
    const current = row.head_payload ? JSON.parse(row.head_payload) : null;
    const expected = command.expected_version;
    let problem = null;
    if (row.head_deleted) problem = 'this ID was deleted and cannot be rewritten';
    else if (expected !== (row.head_version ?? 0)) problem = `starts from version ${expected}, but the current version is ${row.head_version ?? 0}`;
    else if (command.operation === 'delete' && row.head_version === null) problem = 'there is no fact to delete';
    return { id: row.id, collection: row.collection_id, digest: row.digest, command, current, creator: row.creator,
      created_at_ms: row.created_at_ms, expires_at_ms: row.expires_at_ms, problem };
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
  lines.push('', `digest ${proposal.digest.slice(0, 12)}`);
  if (proposal.problem) lines.push(`CANNOT BE APPLIED: ${proposal.problem}`);
  return lines.join('\n');
}
const indent = text => text.split('\n').map(line => '  | ' + line).join('\n');

/** Approving saves the fact in the same step. The digest binds exactly what the owner saw. */
export async function approve(db, proposal, principal = ownerPrincipal(), options = {}) {
  const result = await approveAndWrite(db, principal, { collection: proposal.collection, items: [{ proposal_id: proposal.id, expected_digest: proposal.digest }] });
  if (result.written.includes(proposal.id)) { await signWritten(db, principal, proposal.collection, [proposal.id], options); return 'saved'; }
  if (result.approved_not_written.includes(proposal.id)) return 'approved but not written (the fact changed meanwhile; the assistant must propose again)';
  return 'skipped (expired, changed or already decided)';
}

export async function reject(db, proposal, principal = ownerPrincipal()) {
  try { await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id }); return 'rejected'; }
  catch (error) { if (error instanceof MemoryError) return 'skipped (already decided)'; throw error; }
}

/** Re-propose a pending put with owner-edited text, approve it immediately, and discard the original proposal. */
export async function reviseAndApprove(db, proposal, content, principal = ownerPrincipal(), options = {}) {
  if (proposal.command.operation !== 'put') throw new MemoryError('INVALID_COMMAND');
  const created = await proposeFact(db, assistantPrincipal({ client: 'owner-edit', collections: [proposal.collection] }), {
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
    ...(proposal.command.links !== undefined && { links: proposal.command.links }),
    ...(proposal.command.witnesses !== undefined && { witnesses: proposal.command.witnesses })
  }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const result = await approveAndWrite(db, principal, {
    collection: proposal.collection,
    items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }]
  });
  if (!result.written.includes(created.proposal_id)) return 'skipped (the fact changed meanwhile; review again)';
  await signWritten(db, principal, proposal.collection, [created.proposal_id], options);
  if (created.proposal_id !== proposal.id) await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id }).catch(() => {});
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
export async function setFactDirect(db, { collection = DEFAULT_COLLECTION, fact_id, content, source = 'owner terminal' }, principal = ownerPrincipal({ collections: [collection] }), options = {}) {
  const [owner, col] = authorize(principal, collection, 'memory:approve');
  identifier(fact_id);
  const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(owner, col, fact_id).first();
  if (head?.deleted) throw new MemoryError('DELETED_ID');
  const expected_version = head?.version ?? 0;
  const existing = head?.payload_json ? JSON.parse(head.payload_json) : {};
  const created = await proposeFact(db, assistantPrincipal({ client: 'owner-cli', collections: [col] }), {
    request_id: crypto.randomUUID(), collection: col, fact_id, operation: 'put', expected_version, content, source,
    ...(existing.links !== undefined && { links: existing.links }),
    ...(existing.witnesses !== undefined && { witnesses: existing.witnesses })
  }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const result = await approveAndWrite(db, principal, {
    collection: col, items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }]
  });
  if (!result.written.includes(created.proposal_id)) throw new MemoryError('VERSION_CONFLICT');
  await signWritten(db, principal, col, [created.proposal_id], options);
  return { id: fact_id, collection: col, version: expected_version + 1 };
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
    const run = spawnSync(parts[0], [...parts.slice(1), file], { stdio: 'inherit' });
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
  const total = { written: [], approved_not_written: [], skipped: [] };
  const byCollection = Map.groupBy(shown.filter(p => !p.problem), p => p.collection);
  for (const [collection, list] of byCollection) {
    for (let at = 0; at < list.length; at += MAX_BATCH_APPROVALS) {
      const chunk = list.slice(at, at + MAX_BATCH_APPROVALS);
      const result = await approveAndWrite(db, principal, { collection, items: chunk.map(p => ({ proposal_id: p.id, expected_digest: p.digest })) });
      await signWritten(db, principal, collection, result.written, options);
      for (const key of Object.keys(total)) total[key].push(...result[key]);
    }
  }
  return total;
}

/** Owner review in a terminal: list what assistants proposed, show it exactly, approve by digest or reject. */
import { approveAndWrite, proposeFact, MemoryError, MAX_BATCH_APPROVALS } from '../src/memory/ledger.mjs';
import { discardProposal } from '../src/memory/retention.mjs';
import { ownerPrincipal, assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';

/**
 * Proposal text comes from an assistant. Terminal control sequences could redraw the screen and show
 * something other than what will be saved, so every control and bidirectional-override character is replaced.
 */
export function sanitize(text) {
  return String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '�');
}

export async function listPending(db, principal = ownerPrincipal(), now = Date.now()) {
  const marks = principal.collections.map(() => '?').join(',');
  const rows = (await db.prepare(`SELECT p.id,p.collection_id,p.digest,p.payload_json,p.creator,p.created_at_ms,p.expires_at_ms,
    f.version AS head_version,f.deleted AS head_deleted,v.payload_json AS head_payload
    FROM memory_proposals p
    LEFT JOIN memory_facts f ON f.owner_id=p.owner_id AND f.collection_id=p.collection_id AND f.id=p.fact_id
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE p.owner_id=? AND p.collection_id IN (${marks}) AND p.status='pending' AND p.expires_at_ms>?
    ORDER BY p.created_at_ms,p.id LIMIT 200`).bind(principal.owner_id, ...principal.collections, now).all()).results ?? [];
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
  lines.push('', `digest ${proposal.digest.slice(0, 12)}`);
  if (proposal.problem) lines.push(`CANNOT BE APPLIED: ${proposal.problem}`);
  return lines.join('\n');
}
const indent = text => text.split('\n').map(line => '  | ' + line).join('\n');

/** Approving saves the fact in the same step. The digest binds exactly what the owner saw. */
export async function approve(db, proposal, principal = ownerPrincipal()) {
  const result = await approveAndWrite(db, principal, { collection: proposal.collection, items: [{ proposal_id: proposal.id, expected_digest: proposal.digest }] });
  if (result.written.includes(proposal.id)) return 'saved';
  if (result.approved_not_written.includes(proposal.id)) return 'approved but not written (the fact changed meanwhile; the assistant must propose again)';
  return 'skipped (expired, changed or already decided)';
}

export async function reject(db, proposal, principal = ownerPrincipal()) {
  try { await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id }); return 'rejected'; }
  catch (error) { if (error instanceof MemoryError) return 'skipped (already decided)'; throw error; }
}

/** Re-propose a pending put with owner-edited text, approve it immediately, and discard the original proposal. */
export async function reviseAndApprove(db, proposal, content, principal = ownerPrincipal()) {
  if (proposal.command.operation !== 'put') throw new MemoryError('INVALID_COMMAND');
  const created = await proposeFact(db, assistantPrincipal({ client: 'owner-edit', collections: [proposal.collection] }), {
    collection: proposal.collection,
    fact_id: proposal.command.fact_id,
    operation: 'put',
    expected_version: proposal.command.expected_version,
    content,
    source: proposal.command.source,
    observed_at: proposal.command.observed_at,
    valid_from: proposal.command.valid_from,
    expires_at: proposal.command.expires_at
  }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
  const result = await approveAndWrite(db, principal, {
    collection: proposal.collection,
    items: [{ proposal_id: created.proposal_id, expected_digest: created.digest }]
  });
  if (!result.written.includes(created.proposal_id)) return 'skipped (the fact changed meanwhile; review again)';
  if (created.proposal_id !== proposal.id) await discardProposal(db, principal, { collection: proposal.collection, proposal_id: proposal.id }).catch(() => {});
  return 'edited and saved';
}

/**
 * Approve a list of proposals the owner was just shown in full. Each item carries its own digest, so a proposal
 * that changed after it was listed is skipped, never approved. Never pass proposals that were not displayed.
 */
export async function approveShown(db, shown, principal = ownerPrincipal()) {
  const total = { written: [], approved_not_written: [], skipped: [] };
  const byCollection = Map.groupBy(shown.filter(p => !p.problem), p => p.collection);
  for (const [collection, list] of byCollection) {
    for (let at = 0; at < list.length; at += MAX_BATCH_APPROVALS) {
      const chunk = list.slice(at, at + MAX_BATCH_APPROVALS);
      const result = await approveAndWrite(db, principal, { collection, items: chunk.map(p => ({ proposal_id: p.id, expected_digest: p.digest })) });
      for (const key of Object.keys(total)) total[key].push(...result[key]);
    }
  }
  return total;
}

/** Import markdown as proposals. Nothing becomes memory until the owner approves it. */
import { proposeFact, isCurrent } from '../src/memory/ledger.mjs';
import { parseMarkdown } from './markdown.mjs';
import { assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';
import { DEFAULT_COLLECTION } from './db.mjs';
import { assertWorkspace, deriveWitnesses } from './auto-evidence.mjs';

/** What the ledger already holds for an ID: its head, a proposal still waiting, and whether it ever had witnesses. */
async function existingState(db, owner, collection, factId) {
  const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
    LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
    WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(owner, collection, factId).first();
  const waiting = ((await db.prepare(`SELECT payload_json FROM memory_proposals
    WHERE owner_id=? AND collection_id=? AND fact_id=? AND status='pending' AND expires_at_ms>?`)
    .bind(owner, collection, factId, Date.now()).all()).results ?? []).map(row => JSON.parse(row.payload_json));
  // Only the JSON key can match: quotes inside stored text are escaped.
  const witnessed = waiting.some(c => c.witnesses?.length) || !!(await db.prepare(`SELECT 1 AS ok FROM memory_versions
    WHERE owner_id=? AND collection_id=? AND fact_id=? AND instr(payload_json,'"witnesses":[{')>0 LIMIT 1`).bind(owner, collection, factId).first());
  return { head, waiting, witnessed };
}

const sameWitnesses = (a = [], b = []) => {
  const key = list => JSON.stringify(list.map(w => JSON.stringify(Object.entries(w).sort())).sort());
  return key(a) === key(b);
};

/** With a workspace: what to do with one item, given what is already there. */
function plan(item, witnesses, { head, waiting }) {
  if (waiting.length) {
    return waiting.some(c => c.content === item.content && sameWitnesses(c.witnesses, witnesses)) ? { known: true }
      : { note: 'a proposal with other evidence or text is already waiting; reject it in review, then import again' };
  }
  if (!head) return { args: { expected_version: 0, content: item.content, source: item.source } };
  if (head.deleted || !head.payload_json) return { note: 'this fact was deleted; not proposed again' };
  const current = JSON.parse(head.payload_json);
  if (current.content !== item.content) return { note: 'the approved text was changed since it was imported; left as it is' };
  if (current.witnesses?.length) {
    return sameWitnesses(current.witnesses, witnesses) ? { known: true }
      : { note: 'the approved evidence differs from what the workspace shows now; kept as approved, check the fact' };
  }
  if (!witnesses.length) return { known: true };
  if (!isCurrent({ payload_json: head.payload_json })) return { note: 'the approved fact is not currently valid; no evidence added' };
  // Only the evidence is new: text, source, validity and links stay as approved.
  return { adds_evidence: true, args: { expected_version: head.version, content: current.content, source: current.source,
    observed_at: current.observed_at, valid_from: current.valid_from, expires_at: current.expires_at,
    ...(current.links !== undefined && { links: current.links }) } };
}

export async function importMarkdown(db, text, { name = 'file', collection = DEFAULT_COLLECTION, workspaceDir } = {}) {
  const useEvidence = workspaceDir !== undefined;
  if (useEvidence) await assertWorkspace(workspaceDir);
  const { items, skipped } = parseMarkdown(text, name);
  // The importer is a writer like any assistant: it can propose, not approve.
  const principal = assistantPrincipal({ client: 'import', collections: [collection] });
  const proposals = [], notes = [];
  let withEvidence = 0;
  for (const item of items) {
    const witnesses = useEvidence ? await deriveWitnesses(item.content, { workspaceDir }) : [];
    const state = await existingState(db, principal.owner_id, collection, item.fact_id);
    let next = { args: { expected_version: 0, content: item.content, source: item.source } };
    if (useEvidence) next = plan(item, witnesses, state);
    // Imported earlier with evidence: a plain import must not propose the same note again without it.
    else if (state.witnessed) next = { known: true };
    if (next.note) { notes.push({ fact_id: item.fact_id, source: item.source, reason: next.note }); continue; }
    if (next.known) { proposals.push({ fact_id: item.fact_id, status: 'known' }); continue; }
    let result;
    try {
      result = await proposeFact(db, principal, { collection, fact_id: item.fact_id, operation: 'put', ...next.args,
        ...(witnesses.length && { witnesses }) }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    } catch (error) {
      // The request ID derives from the text, so this same note was proposed before with another line number or day.
      if (error.code !== 'IDEMPOTENCY_CONFLICT') throw error;
      proposals.push({ fact_id: item.fact_id, status: 'known' });
      continue;
    }
    const status = result.status ?? 'stored';
    if (status === 'pending' && witnesses.length) withEvidence++;
    proposals.push({ fact_id: item.fact_id, status, proposal_id: result.proposal_id });
  }
  return { proposed: proposals.filter(p => p.status === 'pending').length, already_known: proposals.filter(p => p.status !== 'pending').length, skipped,
    ...(useEvidence && { with_evidence: withEvidence, notes }) };
}

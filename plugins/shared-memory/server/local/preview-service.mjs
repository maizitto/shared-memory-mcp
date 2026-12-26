/**
 * EXPERIMENTAL. Preview of one pending proposal for the owner, shared by `shared-memory preview` and Studio.
 * Read-only: plain SELECTs only. Nothing is written, no usage counter, approval or digest is touched,
 * and results are never stored. Refusals are MemoryError codes, worded in studio/errors.mjs.
 */
import { authorize, currentRows, factView, hash, identifier, inspectProposal, isCurrent, MemoryError } from '../src/memory/ledger.mjs';
import { generateQuestions, GENERIC_QUESTIONS, previewChange } from './preview.mjs';
import { listPending } from './review.mjs';

/** Size limit of what is sent: the newest notes first, the note being replaced or deleted always. */
export const MAX_PREVIEW_FACTS = 200, MAX_PREVIEW_CHARS = 100_000;
export const DEFAULT_RUNS = 3, DEFAULT_COUNT = 8, NOTE_QUESTIONS = 4, DEFAULT_PREVIEW_MODEL = 'claude-sonnet-5-6';
/** A model name becomes a process argument: it must not look like an option. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,79}$/;
const fail = code => { throw new MemoryError(code); };

/** Everything that will be sent, and how many calls it can take. No model call is made here. */
export async function planPreview(db, principal, { collection, proposal_id, expected_digest, expected_state, runs = DEFAULT_RUNS, count = DEFAULT_COUNT }, now = Date.now()) {
  identifier(collection); identifier(proposal_id);
  const [owner] = authorize(principal, collection, 'memory:approve');
  authorize(principal, collection, 'memory:read');
  const stored = await inspectProposal(db, principal, { collection, proposal_id });
  if (stored.status !== 'pending') fail('PROPOSAL_UNAVAILABLE');
  if (stored.expires_at_ms <= now) fail('PROPOSAL_EXPIRED');
  if (stored.digest !== expected_digest) fail('DIGEST_MISMATCH');
  const pending = (await listPending(db, { ...principal, collections: [collection] }, now)).find(p => p.id === proposal_id);
  if (!pending || pending.problem) fail('PROPOSAL_NOT_APPLICABLE');
  const { command } = pending;
  if (command.operation === 'put' && command.expires_at && Date.parse(command.expires_at) <= now) fail('PROPOSAL_ENDED');

  const rows = (await currentRows(db, owner, collection)).filter(row => isCurrent(row, now));
  // All current heads, sent or not: any change to the approved memory makes a result out of date.
  const state_hash = await hash(JSON.stringify([collection, rows.map(row => [row.id, row.version])]));
  if (expected_state !== undefined && expected_state !== state_hash) fail('MEMORY_CHANGED');
  const newestFirst = [...rows].sort((a, b) => Number(b.id === command.fact_id) - Number(a.id === command.fact_id) || b.recorded_at_ms - a.recorded_at_ms);
  const picked = new Map();
  let chars = 0;
  for (const row of newestFirst) {
    const { content } = factView(row);
    if (picked.size >= MAX_PREVIEW_FACTS || (row.id !== command.fact_id && chars + content.length > MAX_PREVIEW_CHARS)) continue;
    chars += content.length;
    picked.set(row.id, content);
  }
  const facts = rows.filter(row => picked.has(row.id)).map(row => ({ id: row.id, content: picked.get(row.id) }));
  const generic = !facts.length;
  const memory_questions = generic ? Math.min(count, GENERIC_QUESTIONS.length) : count;
  // One call for questions from memory (none when empty), one for the note, the answers, one comparison.
  const calls = (generic ? 0 : 1) + 1 + 2 * runs + 1;
  return {
    collection, proposal_id, digest: stored.digest, state_hash, facts, facts_total: rows.length, facts_sent: facts.length,
    truncated: facts.length < rows.length, generic_questions: generic, memory_questions, runs, calls, max_calls: calls * 2,
    assumes_in_force: command.operation === 'put' && Date.parse(command.valid_from) > now,
    change: { id: command.fact_id, operation: command.operation, content: command.content }
  };
}

export async function runPreview(plan, { provider }) {
  const start = provider.calls;
  const { probes, note_questions } = await generateQuestions({ facts: plan.facts, change: plan.change, provider, memoryCount: plan.memory_questions, noteCount: NOTE_QUESTIONS });
  const out = await previewChange({ facts: plan.facts, change: plan.change, probes, provider, runs: plan.runs });
  const byId = new Map(probes.map(p => [p.id, p]));
  const changes = out.results.filter(r => r.changed).map(({ id, summary }) =>
    ({ question: byId.get(id).question, for_note: byId.get(id).for_note, summary, before: out.before[0][id], after: out.after[0][id] }));
  const { collection, proposal_id, digest, state_hash, runs, generic_questions, assumes_in_force, facts_total, facts_sent, truncated } = plan;
  return { collection, proposal_id, digest, state_hash, model: provider.model, calls: provider.calls - start, questions: probes.length, note_questions, runs,
    generic_questions, assumes_in_force, facts_total, facts_sent, truncated, changes,
    asked: probes.map(({ question, for_note }) => ({ question, for_note })), created_at: new Date().toISOString() };
}

export async function previewProposal(db, principal, { provider, ...request }) {
  return runPreview(await planPreview(db, principal, request), { provider });
}

/** True when the proposal is no longer the pending one that was previewed, or the approved memory changed. */
export async function isStale(result, db, principal) {
  try {
    const { collection, proposal_id, digest: expected_digest, state_hash: expected_state } = result;
    await planPreview(db, principal, { collection, proposal_id, expected_digest, expected_state });
    return false;
  } catch (error) {
    if (error instanceof MemoryError) return true;
    throw error;
  }
}

/** Import markdown as proposals. Nothing becomes memory until the owner approves it. */
import { proposeFact } from '../src/memory/ledger.mjs';
import { parseMarkdown } from './markdown.mjs';
import { assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';
import { DEFAULT_COLLECTION } from './db.mjs';

export async function importMarkdown(db, text, { name = 'file', collection = DEFAULT_COLLECTION } = {}) {
  const { items, skipped } = parseMarkdown(text, name);
  // The importer is a writer like any assistant: it can propose, not approve.
  const principal = assistantPrincipal({ client: 'import', collections: [collection] });
  const proposals = [];
  for (const item of items) {
    const result = await proposeFact(db, principal, { collection, fact_id: item.fact_id, operation: 'put', expected_version: 0,
      content: item.content, source: item.source }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    proposals.push({ fact_id: item.fact_id, status: result.status ?? 'stored', proposal_id: result.proposal_id });
  }
  return { proposed: proposals.filter(p => p.status === 'pending').length, already_known: proposals.filter(p => p.status !== 'pending').length, skipped };
}

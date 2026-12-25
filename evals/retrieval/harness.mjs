import { LocalD1, localSearch, writer } from '../../test/memory/testkit.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { runIndexJob, searchFacts } from '../../src/memory/indexer.mjs';
import { indexLexicalTick } from '../../src/memory/lexical-index.mjs';

const LIMIT = 5, COLLECTION = 'shared', OWNER = 'owner-demo';

async function commit(db, owner, command, operation) {
  const p = await proposeFact(db, writer(owner), command);
  await approveProposal(db, { ...writer(owner), scopes: ['memory:approve'] }, { collection: COLLECTION, proposal_id: p.proposal_id, expected_digest: p.digest });
  return commitProposal(db, writer(owner), { collection: COLLECTION, proposal_id: p.proposal_id }, operation);
}

/** Every fact goes through the normal propose → owner approval → commit path, then both derived indexes are built. */
export async function build(fixture, corpus, search = localSearch(fixture)) {
  const db = await new LocalD1().init();
  for (const fact of [...corpus.facts, ...corpus.excluded]) {
    const owner = fact.state === 'foreign_owner' ? 'owner-other' : OWNER;
    let version = 0;
    for (const content of [...fact.history ?? [], fact.content]) {
      await commit(db, owner, { collection: COLLECTION, request_id: `${fact.id}-${version}`, fact_id: fact.id, operation: 'put', expected_version: version,
        content, source: 'fictional evaluation corpus', observed_at: '2020-01-01', valid_from: fact.state === 'future' ? '2999-01-01' : '2020-01-01',
        ...(fact.state === 'expired' && { expires_at: '2021-01-01' }) }, 'put');
      version++;
    }
    if (fact.state === 'deleted') await commit(db, owner, { collection: COLLECTION, request_id: `${fact.id}-delete`, fact_id: fact.id, operation: 'delete', expected_version: version }, 'delete');
  }
  for (let i = 0; ; i++) { const r = await runIndexJob(db, search); if (r.status === 'idle') break; if (r.status === 'retry_pending' || i > 500) throw new Error(`Indexing failed: ${JSON.stringify(r)}`); }
  for (let i = 0; ; i++) { const r = await indexLexicalTick(db, { owner_id: OWNER, collections: [COLLECTION] }); if (r.status === 'idle') break; if (i > 500) throw new Error('Lexical indexing did not finish.'); }
  return { db, search };
}

export async function run(env, { mode, exactLookup = true, minSimilarity = 0, lexicalIndex = false, partialFallback = false, queries }) {
  const rows = [];
  for (const q of queries) {
    const r = await searchFacts(env.db, writer(), { collection: COLLECTION, query: q.query, mode, limit: LIMIT },
      { embedding: env.search.embedding, vectors: env.search.vectors, minSimilarity, exactLookup, lexicalIndex, partialFallback });
    rows.push({ id: q.id, split: q.split, category: q.category, relevant: q.relevant, method: r.method, degraded: r.degraded ?? false,
      ...(r.match && { match: r.match }),
      result_ids: r.candidates.map(c => c.id), results: r.candidates.map(c => ({ id: c.id, version: c.version })) });
  }
  return rows;
}

/**
 * In-memory native SQLite harness for the Answerability benchmark. Every fact
 * goes through the normal propose -> owner approve -> commit ledger path with
 * the documented hidden states; no production code is modified or bypassed.
 */
import { LocalD1, localSearch, writer } from '../../test/memory/testkit.mjs';
import {
  proposeFact, approveProposal, commitProposal, setCollectionCapacity,
} from '../../src/memory/ledger.mjs';
import { runIndexJob } from '../../src/memory/indexer.mjs';
import { indexLexicalTick } from '../../src/memory/lexical-index.mjs';

export const OWNER = 'owner-demo';
export const OTHER_OWNER = 'owner-other';
export const COLLECTION = 'shared';
export const RESULT_LIMIT = 5;
// Published v2 development-selected MiniLM-L12 cosine threshold. Fixed; never selected on this benchmark.
export const MINILM_MIN_SIMILARITY = 0.45;

const approvePrincipal = owner => ({ owner_id: owner, subject: 'benchmark-owner', collections: [COLLECTION], scopes: ['memory:read', 'memory:write', 'memory:approve'] });

async function commit(db, owner, command, operation) {
  const proposal = await proposeFact(db, writer(owner), command);
  await approveProposal(db, approvePrincipal(owner), { collection: COLLECTION, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
  return commitProposal(db, writer(owner), { collection: COLLECTION, proposal_id: proposal.proposal_id }, operation);
}

export async function buildBenchmarkEnv(dataset, fixture) {
  const db = await new LocalD1().init();
  for (const owner of [OWNER, OTHER_OWNER]) {
    await setCollectionCapacity(db, approvePrincipal(owner), { collection: COLLECTION, capacity: 10000 });
  }
  for (const fact of dataset.facts) {
    const owner = fact.state === 'foreign_owner' ? OTHER_OWNER : OWNER;
    const versions = [...(fact.history ?? []), fact.content];
    const validFrom = fact.state === 'future' ? '2999-01-01' : (fact.valid_from ?? '2020-01-01');
    const expiresAt = fact.state === 'expired' ? (fact.expires_at ?? '2021-01-01') : (fact.expires_at ?? null);
    let version = 0;
    for (const content of versions) {
      await commit(db, owner, {
        collection: COLLECTION, request_id: `${fact.id}-v${version}`, fact_id: fact.id, operation: 'put', expected_version: version,
        content, source: fact.source ?? 'fictional answerability benchmark', observed_at: '2020-01-01',
        valid_from: validFrom, expires_at: expiresAt,
      }, 'put');
      version++;
    }
    if (fact.state === 'deleted') {
      await commit(db, owner, {
        collection: COLLECTION, request_id: `${fact.id}-delete`, fact_id: fact.id, operation: 'delete', expected_version: version,
      }, 'delete');
    }
  }
  const search = localSearch(fixture);
  try {
    for (let i = 0; ; i++) {
      const result = await runIndexJob(db, search);
      if (result.status === 'idle') break;
      if (result.status === 'retry_pending' || i > 2000) throw new Error(`Benchmark indexing failed: ${structuredCloneSafe(result)}`);
    }
    for (let i = 0; ; i++) {
      const result = await indexLexicalTick(db, { owner_id: OWNER, collections: [COLLECTION] });
      if (result.status === 'idle') break;
      if (i > 2000) throw new Error('Benchmark lexical indexing did not finish.');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, search };
}

function structuredCloneSafe(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return { status: 'error' }; }
}

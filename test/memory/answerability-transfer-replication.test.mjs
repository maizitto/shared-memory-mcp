/** Isolated reproducible replication of the rule-only baseline and old-development transfer control.
 * Uses committed fictional fixtures and existing repo modules only; does not execute probe scripts,
 * modify validation/holdout/freeze artifacts or run any external model. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildBenchmarkEnv, COLLECTION, MINILM_MIN_SIMILARITY, OWNER, RESULT_LIMIT } from '../../evals/answerability/harness.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { writer } from './testkit.mjs';
import { analyzeStructured } from '../../evals/answerability/structured-ce/components.mjs';
import { measure } from '../../evals/answerability/structured-ce/selection.mjs';

const root = new URL('../../', import.meta.url);
const readJson = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'));

async function evaluateRuleOnly(datasetPath, vectorPath) {
  const doc = await readJson(datasetPath), fixture = await readJson(vectorPath);
  const env = await buildBenchmarkEnv(doc, fixture);
  const rows = [], results = [];
  try {
    for (const gold of doc.queries) {
      const response = await searchFacts(env.db, writer(OWNER),
        { collection: COLLECTION, query: gold.query, mode: 'hybrid', limit: RESULT_LIMIT },
        { embedding: env.search.embedding, vectors: env.search.vectors, exactLookup: true, lexicalIndex: true, minSimilarity: MINILM_MIN_SIMILARITY });
      const candidates = response.candidates;
      rows.push({ gold, candidates });
      if (!candidates.length) { results.push({ status: 'abstained', candidates: [] }); continue; }
      if (candidates.some(candidate => candidate.retrieval?.channels?.includes('exact_id'))) { results.push({ status: 'supported', candidates }); continue; }
      const analysis = analyzeStructured(gold.query, candidates);
      if (analysis.conflict) { results.push({ status: 'uncertain', candidates: [] }); continue; }
      results.push(analysis.pairs.some(pair => pair.conflictSupport === 1)
        ? { status: 'supported', candidates }
        : { status: 'abstained', candidates: [] });
    }
  } finally { env.db.close(); }
  return { doc, rows, results, metrics: measure(rows, results, new Map(doc.facts.map(fact => [fact.id, fact]))) };
}

test('rule-only baseline reproduces on synthetic development and drops on historical development (transfer control)', async () => {
  const synthetic = await evaluateRuleOnly('evals/answerability/structured-ce/dataset/synthetic-development.json',
    'evals/answerability/structured-ce/vectors/synthetic-development.minilm.json');
  assert.equal(synthetic.metrics.recall, 0.9375);
  assert.deepEqual([synthetic.metrics.abstained, synthetic.metrics.unanswerable], [126, 126]);
  assert.deepEqual([synthetic.metrics.uncertain_recognized, synthetic.metrics.expected_uncertain], [16, 16]);
  assert.equal(synthetic.metrics.false_positives, 0);
  assert.equal(synthetic.metrics.leaks, 0);

  const historical = await evaluateRuleOnly('evals/answerability/dataset/development.json',
    'evals/answerability/vectors/development.minilm.json');
  // Independent-review reported reference: 0.5449 recall, 128/128 abstention, 7/16 uncertain, 0 FP / 74 FN, 0 leaks.
  assert.ok(Math.abs(historical.metrics.recall - 0.5448717948717948) < 1e-12);
  assert.deepEqual([historical.metrics.abstained, historical.metrics.unanswerable], [128, 128]);
  assert.deepEqual([historical.metrics.uncertain_recognized, historical.metrics.expected_uncertain], [7, 16]);
  assert.deepEqual([historical.metrics.false_positives, historical.metrics.false_negatives, historical.metrics.leaks], [0, 74, 0]);

  // Hybrid retrieval control on the same historical development split (reported reference 0.9423, 13/128 abstained):
  // it shows the transfer drop is not caused by retrieval missing the required facts.
  const hybridResults = historical.rows.map(row => row.candidates.length
    ? { status: 'supported', candidates: row.candidates }
    : { status: 'abstained', candidates: [] });
  const hybrid = measure(historical.rows, hybridResults, new Map(historical.doc.facts.map(fact => [fact.id, fact])));
  assert.ok(Math.abs(hybrid.recall - 0.9423076923076923) < 1e-12);
  assert.deepEqual([hybrid.abstained, hybrid.unanswerable], [13, 128]);
  assert.deepEqual([hybrid.uncertain_recognized, hybrid.false_positives, hybrid.false_negatives, hybrid.leaks], [0, 115, 14, 0]);

  assert.ok(synthetic.metrics.recall - historical.metrics.recall > 0.39,
    'rule-only recall falls by the reported transfer gap on the historical generator');
});

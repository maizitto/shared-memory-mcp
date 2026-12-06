/** The evaluation's arithmetic, on hand-checked examples. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firstRelevantRank, recallAt, summarize, objective, chooseThreshold } from '../../evals/retrieval/metrics.mjs';

test('rank, recall@k and MRR follow their textbook definitions', () => {
  assert.equal(firstRelevantRank(['b', 'a', 'c'], ['a']), 2);
  assert.equal(firstRelevantRank(['b', 'c'], ['a']), 0);
  assert.equal(recallAt(['a', 'x', 'b'], ['a', 'b'], 1), 0.5);
  assert.equal(recallAt(['a', 'x', 'b'], ['a', 'b'], 3), 1);
  assert.throws(() => recallAt([], [], 3));
  const rows = [
    { relevant: ['a'], result_ids: ['a'], results: [{ id: 'a', version: 1 }] },
    { relevant: ['b'], result_ids: ['x', 'y', 'b'], results: [{ id: 'x', version: 1 }, { id: 'y', version: 1 }, { id: 'b', version: 1 }] },
    { relevant: ['c'], result_ids: [], results: [] },
    { relevant: [], result_ids: [], results: [] },
    { relevant: [], result_ids: ['old'], results: [{ id: 'old', version: 1 }] },
  ];
  const s = summarize(rows, { isLeak: c => c.id === 'old' });
  assert.deepEqual({ ...s, mrr: Number(s.mrr.toFixed(4)) }, { queries: 5, answerable: 3, unanswerable: 2, recall_at_1: 1 / 3, recall_at_3: 2 / 3, recall_at_5: 2 / 3, mrr: Number(((1 + 1 / 3) / 3).toFixed(4)), abstained: 1, leaked: 1 });
  assert.equal(objective(s), (2 / 3 + 1 / 2) / 2);
});

test('threshold choice: best objective, then MRR, then the stricter threshold', () => {
  const at = (threshold, recall_at_3, abstained, mrr) => ({ threshold, development: { recall_at_3, abstained, unanswerable: 2, mrr } });
  assert.equal(chooseThreshold([at(0.3, 1, 0, 1), at(0.5, 0.8, 2, 0.8), at(0.4, 0.9, 1, 0.9)]), 0.5);
  assert.equal(chooseThreshold([at(0.3, 1, 1, 0.9), at(0.4, 1, 1, 0.95)]), 0.4);
  assert.equal(chooseThreshold([at(0.3, 1, 1, 0.9), at(0.4, 1, 1, 0.9)]), 0.4);
});

test('the committed corpus is well formed: unique IDs, valid labels, every category in both splits', () => {
  const corpus = JSON.parse(readFileSync(new URL('../../evals/retrieval/corpus.json', import.meta.url)));
  const ids = new Set(corpus.facts.map(f => f.id)), excluded = new Set(corpus.excluded.map(f => f.id));
  assert.equal(ids.size, corpus.facts.length); assert.equal(new Set(corpus.queries.map(q => q.id)).size, corpus.queries.length);
  for (const q of corpus.queries) {
    assert.ok(['development', 'holdout'].includes(q.split), q.id); assert.ok(Object.hasOwn(corpus.categories, q.category), q.id);
    assert.ok(q.relevant.every(id => ids.has(id) && !excluded.has(id)), q.id);
    assert.equal(q.category === 'no_answer', q.relevant.length === 0, q.id);
  }
  for (const split of ['development', 'holdout']) for (const category of Object.keys(corpus.categories))
    assert.ok(corpus.queries.some(q => q.split === split && q.category === category), `${split}/${category}`);
});

test('the optional BGE-M3 helper sends only corpus text and validates the Workers AI response', async () => {
  const { corpusTexts, embedTexts, DIMENSIONS } = await import('../../evals/retrieval/embed-workers-ai.mjs');
  const corpus = JSON.parse(readFileSync(new URL('../../evals/retrieval/corpus.json', import.meta.url)));
  const texts = corpusTexts(corpus), sent = [];
  assert.equal(texts.length, 105); assert.ok(texts.includes(corpus.queries[0].query) && texts.includes(corpus.facts[4].history[0]));
  const account = 'a'.repeat(32), ok = rows => ({ ok: true, status: 200, json: async () => ({ success: true, result: { shape: [rows.length, DIMENSIONS], data: rows } }) });
  const fetch = async (url, init) => { sent.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization }); return ok(JSON.parse(init.body).text.map((_, i) => Array.from({ length: DIMENSIONS }, (_, d) => (d === i % DIMENSIONS ? 1 : 0)))); };
  const vectors = await embedTexts(texts, { account, token: 'test-token', fetch });
  assert.equal(Object.keys(vectors).length, 105); assert.equal(sent.length, 4); assert.ok(sent.every(s => s.body.text.length <= 32));
  assert.equal(sent[0].url, `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/baai/bge-m3`); assert.equal(sent[0].auth, 'Bearer test-token');
  assert.deepEqual(sent.flatMap(s => s.body.text), texts);
  await assert.rejects(embedTexts(texts, { account: 'bad', token: 'x', fetch }), /CLOUDFLARE_ACCOUNT_ID/);
  await assert.rejects(embedTexts(['a'], { account, token: 'x', fetch: async () => ok([[1, 2]]) }), /Invalid embedding/);
  await assert.rejects(embedTexts(['a'], { account, token: 'x', fetch: async () => ok([]) }), /shape/);
  await assert.rejects(embedTexts(['a'], { account, token: 'x', fetch: async () => ({ ok: false, status: 403, json: async () => ({ success: false }) }) }), /HTTP 403/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dcg, ndcg, evaluateRetrieval, evaluateTurn2Session, buildCorpus, isScored, parseSessionDate, splitText, stratifiedSample } from '../../evals/longmemeval/lib.mjs';
import { evaluateQuestion } from '../../evals/longmemeval/harness.mjs';
import { cachedProvider } from '../../evals/longmemeval/cache.mjs';
import { builtinEmbeddingProvider } from '../../evals/longmemeval/fake-provider.mjs';

const path = name => fileURLToPath(new URL(`../../evals/longmemeval/${name}`, import.meta.url));
const fixture = JSON.parse(readFileSync(path('fixture.json'), 'utf8'));
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

test('the DCG is the official one: ranks one and two have the same weight', () => {
  near(dcg([1, 1, 1], 10), 2 + 1 / Math.log2(3));
  near(dcg([0, 1], 10), 1);
  near(dcg([1, 1, 1], 1), 1);
  assert.equal(dcg([], 5), 0);
  near(ndcg([1, 0], ['b'], ['a', 'b', 'c'], 5), 1);
  near(ndcg([0, 1, 2], ['c'], ['a', 'b', 'c'], 5), 1 / Math.log2(3));
  assert.equal(ndcg([0], [], ['a'], 5), 0);
});

test('recall and nDCG on rankings shorter than k', () => {
  assert.deepEqual(evaluateRetrieval([], ['b'], ['a', 'b'], 5), { recall_any: 0, recall_all: 0, ndcg_any: 0 });
  assert.deepEqual(evaluateRetrieval([1], ['a', 'b'], ['a', 'b'], 5), { recall_any: 1, recall_all: 0, ndcg_any: 0.5 });
});

test('turn rankings are cut at k distinct sessions', () => {
  const corpus = ['s1_1', 's1_2', 's2_1', 'answer_a_1'];
  const found = evaluateTurn2Session([0, 1, 3], ['answer_a_1'], corpus, 2);
  assert.equal(found.recall_any, 1);
  near(found.ndcg_any, 1 / Math.log2(3));
  assert.equal(evaluateTurn2Session([0, 2, 3], ['answer_a_1'], corpus, 2).recall_any, 0);
  // Fewer distinct sessions than k: everything returned counts, and the ideal covers every turn of the session.
  assert.deepEqual(evaluateTurn2Session([0], ['answer_a_1', 'answer_a_3'], ['answer_a_1', 'answer_a_3', 's_1'], 5), { recall_any: 1, recall_all: 1, ndcg_any: 0.5 });
  // A turn without the answer from an evidence session is not a hit.
  assert.equal(evaluateTurn2Session([0], ['answer_a_2'], ['noans_a_1', 'answer_a_2'], 5).recall_any, 0);
});

test('corpus, labels and skipped questions follow the official script', () => {
  assert.deepEqual(fixture.filter(isScored).map(q => q.question_id), ['fx-lantern', 'fx-ferry']);
  const turn = buildCorpus(fixture[0], 'turn');
  assert.deepEqual(turn.corpusIds, ['sess_fx_01_1', 'sess_fx_01_3', 'answer_fx_lantern_1', 'noans_fx_lantern_3', 'sess_fx_02_1', 'sess_fx_02_3']);
  assert.deepEqual(turn.correctDocs, ['answer_fx_lantern_1']);
  assert.equal(turn.items[0].date, '2023-05-10T00:15:00.000Z');
  const session = buildCorpus(fixture[0], 'session');
  assert.deepEqual(session.correctDocs, ['answer_fx_lantern']);
  assert.equal(session.items[0].text, 'I want a soup recipe with leeks. How long should the soup simmer?');
  assert.deepEqual(buildCorpus(fixture[3], 'session').corpusIds, ['noans_fx_tent']);
  assert.equal(parseSessionDate('2023/05/20 (Sat) 02:21'), '2023-05-20T02:21:00.000Z');
  assert.throws(() => parseSessionDate('20/05/2023'));
});

test('long text becomes consecutive pieces and the sample keeps the types', () => {
  assert.deepEqual(splitText('abcdefg', 3), ['abc', 'def', 'g']);
  assert.deepEqual(splitText('ab\u{1F600}c', 3), ['ab', '\u{1F600}c']);
  assert.deepEqual(splitText('ab    ', 2), ['ab']);
  assert.deepEqual(splitText('', 5), []);
  const entries = Array.from({ length: 40 }, (_, i) => ({ i, question_type: i < 30 ? 'a' : 'b' }));
  const sample = stratifiedSample(entries, 8, 7);
  assert.equal(sample.filter(e => e.question_type === 'a').length, 6);
  assert.equal(sample.length, 8);
  assert.deepEqual(stratifiedSample(entries, 8, 7), sample);
});

test('no original ID or label reaches the database', async () => {
  for (const granularity of ['turn', 'session']) for (const entry of fixture) {
    let dump = '';
    await evaluateQuestion(entry, { granularity, inspect: db => {
      for (const { name } of db.raw.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) dump += JSON.stringify(db.raw.prepare(`SELECT * FROM "${name}"`).all());
    } });
    assert.match(dump, /t000001/);
    assert.doesNotMatch(dump, /answer|noans/i);
    for (const id of [entry.question_id, ...entry.haystack_session_ids]) assert.ok(!dump.includes(id), id);
  }
});

test('more turns than the default capacity, and pieces of one turn counted once', async () => {
  const entry = structuredClone(fixture[0]);
  entry.haystack_sessions[0] = Array.from({ length: 205 }, (_, i) => ({ role: 'user', content: `Filler note ${i}` }));
  entry.haystack_sessions[1][0].content = 'lantern colour Mirela bought. '.repeat(600);
  const outcome = await evaluateQuestion(entry);
  assert.equal(outcome.facts, 211);
  assert.equal(outcome.returned, 3);
  assert.equal(outcome.any5, 1);
  assert.equal(outcome.ndcg5, 1);
});

test('the built-in configuration runs hybrid through an injected provider and caches vectors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inner = builtinEmbeddingProvider();
  const first = cachedProvider(inner, dir);
  const outcome = await evaluateQuestion(fixture[1], { embedding: first });
  assert.equal(outcome.any5, 1);
  assert.ok(first.stats.misses > 0);
  await first.close();
  const second = cachedProvider(inner, dir);
  await evaluateQuestion(fixture[1], { embedding: second });
  assert.equal(second.stats.misses, 0);
  near((await second.embed('Oskar booked the island ferry to Brennholm.'))[0], Math.fround((await inner.embed('Oskar booked the island ferry to Brennholm.'))[0]));
  await second.close();
  await assert.rejects(evaluateQuestion(fixture[1], { embedding: { ...inner, embed: async () => { throw new Error('offline'); } } }), /Indexing failed/);
});

test('the command line scores the fixture and stores results without text', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'results.json');
  const run = (...args) => spawnSync(process.execPath, ['--experimental-sqlite', path('run.mjs'), '--data', path('fixture.json'), ...args], { encoding: 'utf8', timeout: 60000 });
  const refused = run('--config', 'lexical');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Unexpected dataset hash/);
  assert.match(run('--config', 'lexical', '--any-data', '--write').stderr, /need --out/);
  for (const args of [['--config', 'lexical'], ['--config', 'builtin', '--provider-module', path('fake-provider.mjs'), '--cache', join(dir, 'cache')]]) {
    const result = run(...args, '--any-data', '--workers', '2', '--write', '--out', out);
    assert.equal(result.status, 0, result.stderr);
  }
  const stored = readFileSync(out, 'utf8');
  const { runs } = JSON.parse(stored);
  assert.deepEqual(Object.keys(runs), ['lexical-turn', 'builtin-turn']);
  assert.deepEqual(runs['lexical-turn'].skipped, { abstention: 1, no_user_evidence: 1 });
  assert.equal(runs['lexical-turn'].overall.questions, 2);
  assert.deepEqual(Object.keys(runs['builtin-turn'].outcomes), ['fx-lantern', 'fx-ferry']);
  assert.doesNotMatch(stored, /lantern that Mirela|Brennholm|teal/i);
});

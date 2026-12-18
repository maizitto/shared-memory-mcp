import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSignals } from '../../evals/answerability/soft-ce/features.mjs';
import { decide, landmarks, groupFolds, logistic, predict, sweep } from '../../evals/answerability/soft-ce/selection.mjs';

test('soft CE sees content and retrieval scores, not IDs, versions, sources or gold', () => {
  const query = 'What does Haven Market charge for delivery?';
  const candidate = { id: 'memory.a', version: 1, content: 'Haven Market has a courtyard.', retrieval: { channels: ['lexical'], lexical_score: 9 } };
  const signals = extractSignals(query, [candidate], [2]);
  assert.equal(signals.pair[0].core[1], 0); // isolated Engine denies support
  assert.deepEqual(extractSignals(query, [{ ...candidate, id: 'other', version: 9,
    source: 'other source', expected_status: 'abstained', required_fact_ids: [] }], [2]), signals);
  const flat = x => ({ mean: x.map(() => 0), scale: x.map(() => 1), weights: [2, ...x.map(() => 0)] });
  const model = { pair: flat(signals.pair[0].core), query: flat(signals.query.core) };
  const pred = predict({ signal: signals, candidates: [candidate], scores: [2] },
    { family: 'core', gate: 'query', rank: 'ce' }, model);
  assert.strictEqual(decide(pred, 2).candidates[0], candidate); // no Engine veto
  assert.deepEqual(decide(pred, 2.001), { status: 'abstained', candidates: [] });
  assert.throws(() => extractSignals(query, [candidate], [NaN]), /Unaligned/);
  assert.throws(() => extractSignals(query, [candidate], []), /Unaligned/);
  const exact = { ...candidate, retrieval: { channels: ['exact_id'] } };
  const list = [exact, candidate];
  assert.equal(extractSignals(query, list, [-40, 10]), null);
  assert.deepEqual(decide(predict({ signal: null, candidates: list }), 'none').candidates, list);
  assert.equal(decide(predict({ signal: null, candidates: [] }), 'all').status, 'abstained');
});

test('grouped folds keep shared groups together and the ridge fit shrinks weights', () => {
  const rows = ['one', 'two', 'one', 'three', 'four'].map(group_id => ({ gold: { group_id } }));
  const folds = groupFolds(rows, 3, 'test');
  assert.equal(folds.flat().length, rows.length);
  assert.equal(folds.filter(fold => fold.some(r => r.gold.group_id === 'one')).length, 1);
  assert.deepEqual(groupFolds([...rows].reverse(), 3, 'test').map(f => f.map(r => r.gold.group_id).sort()),
    folds.map(f => f.map(r => r.gold.group_id).sort()));
  const examples = [-3, -1, 1, 3].map(x => ({ x: [x, 1], y: Number(x > 0) }));
  const weak = logistic(examples, 0.01), strong = logistic(examples, 0.5);
  assert.ok(weak.weights[1] > strong.weights[1] && strong.weights[1] > 0);
  assert.equal(weak.weights[2], 0);
});

test('strict thresholds prioritize abstention over recall once feasible and reject leaks', () => {
  const p = (recall, abstention, leaks = 0) => ({ recall, abstention, leaks, threshold: 1 });
  const points = [p(0.95, 0.95), p(0.99, 0.30), p(0.96, 0.80), p(0.97, 0.99, 1), p(0.94, 0.85)];
  const chosen = landmarks(points);
  assert.strictEqual(chosen.highRecall, points[2]);
  assert.strictEqual(chosen.highAbstention, points[0]);
  assert.strictEqual(chosen.maxRecall, points[1]);
  const factById = new Map([['a', { state: 'current' }], ['b', { state: 'current' }], ['x', { state: 'expired' }]]);
  const candidate = id => ({ id, version: 1 });
  const rows = [
    { gold: { expected_status: 'supported', required_fact_ids: ['a', 'b'] } },
    { gold: { expected_status: 'abstained', excluded_fact_ids: ['x'] } },
    { gold: { expected_status: 'uncertain' } },
  ];
  const pointsWithLeak = sweep(rows, [
    { score: 2, ordered: [candidate('a')], filterScores: null },
    { score: 1, ordered: [candidate('x')], filterScores: null },
    { score: 1, ordered: [candidate('a')], filterScores: null },
  ], factById);
  assert.equal(pointsWithLeak.find(point => point.threshold === 1).leaks, 1);
  assert.deepEqual(landmarks(pointsWithLeak).maxRecall,
    { threshold: 2, recall: 0.5, abstention: 1, recall_units: 0.5, answerable: 1, abstained: 1, unanswerable: 1, leaks: 0 });
});

test('the frozen point and its only exploratory result are hash-bound', async () => {
  const dir = new URL('../../evals/answerability/soft-ce/', import.meta.url);
  const bytes = file => readFile(new URL(file, dir));
  const json = async file => JSON.parse(await bytes(file));
  const hash = async file => createHash('sha256').update(await bytes(file)).digest('hex');
  const [dev, frozen, started, result] = await Promise.all(
    ['development-frontier.json', 'frozen.json', 'validation-started.json', 'validation-result.json'].map(json));
  assert.equal(dev.validation_opened, false);
  assert.equal(frozen.status, 'frozen_before_validation');
  assert.equal(frozen.development_frontier_sha256, await hash('development-frontier.json'));
  for (const [file, digest] of Object.entries(frozen.pins)) assert.equal(await hash(file), digest, file);
  const frozenSha = await hash('frozen.json');
  assert.equal(started.frozen_sha256, frozenSha);
  assert.equal(result.frozen_sha256, frozenSha);
  assert.ok(Date.parse(frozen.frozen_at) <= Date.parse(started.started_at));
  assert.equal(result.validation_attempts, 1);
  assert.deepEqual(result.config, frozen.selected.config);
  assert.equal(result.threshold, frozen.selected.threshold);
  assert.equal(result.blind_used, false);
  assert.equal(result.promoted, false);
  assert.equal(result.status, 'exploratory_non_independent');
  assert.equal(result.joint_gate_passed, result.point.recall > 0.95 && result.point.abstention > 0.80 && result.point.leaks === 0);
});

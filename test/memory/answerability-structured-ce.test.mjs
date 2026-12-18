/** Structured CE isolated experiment: components, feature isolation, frozen artifact and regression checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { analyzeStructured } from '../../evals/answerability/structured-ce/components.mjs';
import { extractStructuredSignals, queryVector, pairVector } from '../../evals/answerability/structured-ce/features.mjs';
import { decide, measure, predict } from '../../evals/answerability/structured-ce/selection.mjs';
import { validateSyntheticDataset } from '../../evals/answerability/structured-ce/dataset.mjs';

const dir = new URL('../../evals/answerability/structured-ce/', import.meta.url);
const readJson = async file => JSON.parse(await readFile(new URL(file, dir), 'utf8'));
const hash = async file => createHash('sha256').update(await readFile(new URL(file, dir))).digest('hex');

const candidate = (id, content, extra = {}) => ({
  id, version: 1, collection: 'shared', content, source: 'fictional test fixture',
  observed_at: '2026-01-01T00:00:00.000Z', valid_from: '2025-01-01', expires_at: null,
  recorded_at_utc: '2026-01-01T00:00:00.000Z', actor: 'simulated-client',
  retrieval: { channels: ['lexical'], lexical_score: 1 },
  ...extra,
});

test('Constraint Matcher checks qualifiers, units and scope from authorized content only', () => {
  const entity = 'Alvethmarch Glassworks';
  const parking = candidate('SECRET_FACT_ID', `Parking at ${entity} costs 4 euros. The Alvethmarch Glassworks register notes this.`);
  const standard = candidate('OTHER_FACT_ID', `At ${entity}, a standard visit costs 9 euros. The Alvethmarch Glassworks register notes this.`);
  const covered = analyzeStructured(`What is the parking fee at ${entity}?`, [parking, standard]);
  assert.equal(covered.pairs[0].qualifierCoverage, 1);
  assert.equal(covered.pairs[0].frameValuePresent, 1);
  assert.equal(covered.pairs[1].qualifierCoverage, 0);
  const missing = analyzeStructured(`What is the delivery fee at ${entity}?`, [parking, standard]);
  assert.equal(missing.pairs[0].qualifierCoverage, 0);
  assert.ok(missing.diagnostics.reasonCounts.missing_qualifier >= 2);

  const dollars = analyzeStructured(`What is the standard visit price at ${entity} in dollars?`, [standard]);
  assert.equal(dollars.pairs[0].unitConflict, 1);
  const euros = analyzeStructured(`What is the standard visit price at ${entity} in euros?`, [standard]);
  assert.equal(euros.pairs[0].unitConflict, 0);
  assert.equal(euros.pairs[0].scopeMatch, 1);

  const height = candidate('HEIGHT', `The tower at ${entity} is 18 meters tall. The Alvethmarch Glassworks register notes this.`);
  assert.equal(analyzeStructured(`How tall is the tower at ${entity} in meters?`, [height]).pairs[0].unitConflict, 0);
  assert.equal(analyzeStructured(`How tall is the tower at ${entity} in feet?`, [height]).pairs[0].unitConflict, 1);

  const condition = candidate('COND', `Visitors may access ${entity} only with a guide. The Alvethmarch Glassworks register notes this.`);
  assert.equal(analyzeStructured(`Under what condition can visitors access ${entity}?`, [condition]).pairs[0].scopeMatch, 1);
  const without = analyzeStructured(`Can visitors access ${entity} without a guide?`, [condition]);
  assert.equal(without.pairs[0].scopeConflict, 1);
  assert.equal(without.pairs[0].scopeMatch, 0);

  const serialized = JSON.stringify(covered);
  assert.equal(serialized.includes('SECRET_FACT_ID'), false);
  assert.equal(serialized.includes('OTHER_FACT_ID'), false);
  assert.equal(serialized.includes('Parking at'), false);
  assert.equal(serialized.includes(entity), false);
});

test('features never read candidate IDs, versions, sources, actors or gold/annotation fields', () => {
  const query = 'What is the parking fee at Alvethmarch Glassworks?';
  const base = candidate('fact.one', 'Parking at Alvethmarch Glassworks costs 4 euros. The Alvethmarch Glassworks register notes this.');
  const mutated = {
    ...base, id: 'different.id', version: 99, source: 'another source', collection: 'other', actor: 'other-actor',
    expected_status: 'abstained', required_fact_ids: [], annotation: { value: '4 euros', modifiers: ['parking'] },
  };
  const a = extractStructuredSignals(query, [base], [0.4], undefined);
  const b = extractStructuredSignals(query, [mutated], [0.4], undefined);
  assert.deepEqual(a.analysis, b.analysis);
  assert.deepEqual(queryVector(a, 'full'), queryVector(b, 'full'));
  assert.deepEqual(pairVector(a, 0, 'full'), pairVector(b, 0, 'full'));
  assert.throws(() => extractStructuredSignals(query, [base], [NaN], undefined), /Unaligned/);
  assert.throws(() => extractStructuredSignals(query, [base], [], undefined), /Unaligned/);
});

test('Temporal Reasoner compares required time with fact evidence and runtime validity windows', () => {
  const entity = 'Alvethmarch Glassworks';
  const current = candidate('p', `At ${entity}, a standard visit costs 12 euros. The Alvethmarch Glassworks register notes this.`,
    { valid_from: '2026-01-01', expires_at: '2027-01-01' });
  const present = analyzeStructured(`What is the current standard visit price at ${entity}?`, [current]);
  assert.equal(present.pairs[0].temporalMatch, 1);
  assert.equal(present.pairs[0].metadataWindowMatch, 1);
  assert.equal(present.pairs[0].conflictSupport, 1);

  const past = analyzeStructured(`What was the standard visit price at ${entity} before the change?`, [current]);
  assert.equal(past.pairs[0].temporalMismatch, 1);
  assert.equal(past.pairs[0].temporalMatch, 0);
  assert.equal(past.pairs[0].conflictSupport, 0);

  const oldWindow = analyzeStructured(`What is the standard visit price at ${entity} in 2024?`, [current]);
  assert.equal(oldWindow.pairs[0].metadataWindowMismatch, 1);
  assert.equal(oldWindow.pairs[0].conflictSupport, 0);
  const goodWindow = analyzeStructured(`What is the standard visit price at ${entity} in 2026?`, [current]);
  assert.equal(goodWindow.pairs[0].metadataWindowMismatch, 0);
  assert.equal(goodWindow.pairs[0].conflictSupport, 1);

  const correction = candidate('c', `Previously the delivery fee at ${entity} was 12 euros; the delivery fee at ${entity} is now 8 euros. The Alvethmarch Glassworks register notes this.`);
  const now = analyzeStructured(`What is the current delivery fee at ${entity}?`, [correction]);
  assert.equal(now.pairs[0].conflictSupport, 1);
  assert.equal(now.conflict, false);
  const before = analyzeStructured(`What was the delivery fee at ${entity} before the change?`, [correction]);
  assert.equal(before.pairs[0].conflictSupport, 1);
  assert.equal(before.conflict, false);
});

test('Conflict Resolver marks uncertain only for same subject/attribute/scope/time incompatible evidence', () => {
  const entity = 'Alvethmarch Glassworks';
  const suffix = `The Alvethmarch Glassworks register notes this.`;
  const p4 = candidate('p4', `Parking at ${entity} costs 4 euros. ${suffix}`);
  const p7 = candidate('p7', `Parking at ${entity} costs 7 euros. ${suffix}`);
  const std = candidate('std', `At ${entity}, a standard visit costs 9 euros. ${suffix}`);
  const conflict = analyzeStructured(`What is the parking fee at ${entity}?`, [p4, p7, std]);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.pairs[0].conflictSupport, 1);
  assert.equal(conflict.pairs[1].conflictSupport, 1);
  assert.equal(conflict.pairs[2].inConflict, 0);
  assert.deepEqual(decide({ conflict: true, score: 100, ordered: [p4, p7] }, 'all'), { status: 'uncertain', candidates: [] });

  const compatible = analyzeStructured(`What is the parking fee at ${entity}?`, [p4, candidate('p4b', `Parking at ${entity} costs 4 euros. ${suffix}`)]);
  assert.equal(compatible.conflict, false);

  const otherScope = analyzeStructured(`What is the standard visit price at ${entity}?`, [p4, p7, std]);
  assert.equal(otherScope.conflict, false);
  assert.equal(otherScope.pairs[2].conflictSupport, 1);

  const pastOnly = candidate('old', `Previously parking at ${entity} cost 4 euros. ${suffix}`);
  const current = candidate('now', `Parking at ${entity} costs 7 euros. ${suffix}`);
  const temporalControl = analyzeStructured(`What is the parking fee at ${entity}?`, [pastOnly, current]);
  assert.equal(temporalControl.conflict, false);
  assert.equal(temporalControl.pairs[1].conflictSupport, 1);

  const otherSubject = candidate('other', `Parking at Brindorweald Granary costs 7 euros. The Brindorweald Granary register notes this.`);
  const subjectControl = analyzeStructured(`What is the parking fee at ${entity}?`, [p4, otherSubject]);
  assert.equal(subjectControl.conflict, false);

  const hours = candidate('hours', `${entity} opening hours are Monday to Friday from 09:00 to 16:30. ${suffix}`);
  const multi = analyzeStructured(`For ${entity}, what is the standard visit price and what are the opening hours?`, [std, hours]);
  assert.equal(multi.conflict, false);
  assert.equal(multi.query.parts, 2);
});

test('exact_id passthrough, fractional recall and uncertain accounting are preserved', () => {
  const exact = candidate('fact.syn.reg.price', 'At Acme Works, a standard visit costs 9 euros.', { retrieval: { channels: ['exact_id'] } });
  assert.equal(extractStructuredSignals('fact.syn.reg.price', [exact], [-1], undefined), null);
  const pred = predict({ signal: null, candidates: [exact] }, { family: 'full', gate: 'query' }, null);
  assert.deepEqual(decide(pred, 'none'), { status: 'supported', candidates: [exact] });

  const factById = new Map([['a', { state: 'current' }], ['b', { state: 'current' }], ['x', { state: 'expired' }]]);
  const rows = [
    { gold: { expected_status: 'supported', required_fact_ids: ['a', 'b'], excluded_fact_ids: [] } },
    { gold: { expected_status: 'abstained', required_fact_ids: [], excluded_fact_ids: ['x'] } },
    { gold: { expected_status: 'uncertain', required_fact_ids: [], excluded_fact_ids: [] } },
  ];
  const candidateObj = id => ({ id, version: 1 });
  const point = measure(rows, [
    { status: 'supported', candidates: [candidateObj('a')] },
    { status: 'uncertain', candidates: [] },
    { status: 'uncertain', candidates: [] },
  ], factById);
  assert.equal(point.recall, 0.5);
  assert.equal(point.abstention, 0);
  assert.equal(point.uncertain_recognized, 1);
  assert.equal(point.uncertain_unanswerable, 1);
  assert.equal(point.leaks, 0);

  const leak = measure([{ gold: { expected_status: 'abstained', required_fact_ids: [], excluded_fact_ids: ['x'] } }],
    [{ status: 'supported', candidates: [candidateObj('x')] }], factById);
  assert.equal(leak.leaks, 1);
  assert.equal(leak.false_positives, 1);
});

test('new synthetic fixtures validate, stay isolated and the frozen Structured CE artifact is hash-bound', async () => {
  const dev = await readJson('./dataset/synthetic-development.json');
  const reg = await readJson('./dataset/synthetic-regressions.json');
  const devCheck = validateSyntheticDataset(dev, { split: 'synthetic-development' });
  const regCheck = validateSyntheticDataset(reg, { split: 'synthetic-regressions' });
  assert.equal(devCheck.ok, true, JSON.stringify(devCheck.errors.slice(0, 5)));
  assert.equal(regCheck.ok, true, JSON.stringify(regCheck.errors.slice(0, 5)));
  assert.equal(dev.facts.length, 170);
  assert.equal(dev.queries.length, 350);
  assert.equal(devCheck.summary.groups, 48);
  assert.equal(devCheck.summary.expected_status_counts.supported, 208);
  assert.equal(devCheck.summary.expected_status_counts.abstained, 126);
  assert.equal(devCheck.summary.expected_status_counts.uncertain, 16);
  for (const language of ['en', 'it', 'fr', 'es', 'de']) assert.ok(devCheck.summary.language_counts[language] > 0, language);
  assert.equal(dev.manifest.blind_commitment_sha256, null);

  const frozen = await readJson('./frozen.json');
  assert.equal(frozen.format, 'shared-memory-answerability-structured-ce-freeze-v1');
  assert.equal(frozen.status, 'frozen_on_synthetic_development_only');
  assert.equal(frozen.promoted, false);
  assert.equal(frozen.blind_used, false);
  assert.equal(frozen.validation_or_historical_holdout_used, false);
  assert.equal(frozen.selected.family, 'full');
  assert.equal(frozen.target_check.targets_met, true);
  assert.equal(frozen.target_check.recall_gt_95, true);
  assert.equal(frozen.target_check.abstention_gt_80, true);
  assert.equal(frozen.target_check.zero_leaks, true);
  assert.equal(frozen.target_check.ambiguity_recognized_without_control_loss, true);
  assert.equal(frozen.selected.point.leaks, 0);
  assert.ok(frozen.selected.point.recall > 0.95);
  assert.ok(frozen.selected.point.abstention > 0.80);
  assert.equal(frozen.selected.point.expected_uncertain, frozen.selected.point.uncertain_recognized);
  for (const [file, digest] of Object.entries(frozen.pins)) assert.equal(await hash(file), digest, file);
  assert.equal(await hash('./development-report.json'), frozen.development_report_sha256);
  assert.equal(frozen.dataset_sha256, await hash('./dataset/synthetic-development.json'));
  assert.equal(frozen.regression_dataset_sha256, await hash('./dataset/synthetic-regressions.json'));
  assert.equal(frozen.model.family, 'full');
  assert.equal(frozen.model.query.weights.length, frozen.model.feature_lengths.query + 1);
  assert.equal(frozen.model.pair.weights.length, frozen.model.feature_lengths.pair + 1);

  const entity = 'Vesperlyn Glassworks';
  const sample = candidate('sample', `Parking at ${entity} costs 4 euros. The Vesperlyn Glassworks register notes this.`);
  const signal = extractStructuredSignals(`What is the parking fee at ${entity}?`, [sample], [0.25], undefined);
  assert.equal(queryVector(signal, 'full').length, frozen.model.feature_lengths.query);
  assert.equal(pairVector(signal, 0, 'full').length, frozen.model.feature_lengths.pair);
  const prediction = predict({ signal, candidates: [sample] }, frozen.selected.config, frozen.model);
  assert.equal(prediction.ordered.length, 1);
  assert.ok(Number.isFinite(prediction.score));
  assert.equal(decide(prediction, frozen.selected.threshold).status, 'supported');
  assert.equal(decide({ ...prediction, conflict: true }, frozen.selected.threshold).status, 'uncertain');
});

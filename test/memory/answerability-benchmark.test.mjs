/** Answerability benchmark infrastructure: freeze/validation, metrics, adapter contracts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  BENCHMARK_FORMAT, BENCHMARK_VERSION, FREEZE_FORMAT, FROZEN_SEED, FROZEN_AT, SPLIT_RULE,
  CATEGORIES, CATEGORY_COUNTS, LANGUAGE_COUNTS, LANGUAGE_QUOTAS, GROUP_COUNTS, HIDDEN_STATES,
} from '../../evals/answerability/constants.mjs';
import { payloadSha256, sha256Hex, textSimilarity } from '../../evals/answerability/lib.mjs';
import {
  validateDataset, validateCrossSplit, validateFreezeManifest, loadPriorDocs, verifyGoldStructural, verifyGoldEvidence,
} from '../../evals/answerability/validate.mjs';
import { summarizeSplit, wilson95, summarizeTiming } from '../../evals/answerability/metrics.mjs';
import { rerankWithCrossEncoder, hybridAnswerability, hybridCrossEncoderAnswerability } from '../../evals/answerability/adapters/hybrid.mjs';
import { selectThreshold, CRITERION } from '../../evals/answerability/adapters/cross-encoder-selection.mjs';
import { verifyCrossEncoderModel } from '../../evals/answerability/adapters/cross-encoder.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const codes = result => result.errors.map(error => error.code);

function minimalDoc(split = 'development', prefix = 'dev') {
  const fact = {
    id: `fact.${prefix}.g0001.f1`, group_id: `grp.${prefix}.0001`, split,
    content: 'Bronvale Clinic charges 9 euros for a standard visit.', language: 'en',
    state: 'current', valid_from: '2026-01-01', expires_at: null,
    source: 'fictional answerability benchmark unit fixture',
  };
  const query = {
    id: `q.${prefix}.0001`, group_id: `grp.${prefix}.0001`, split, language: 'en',
    category: 'entity_attribute_value', query: 'What is the standard visit price at Bronvale Clinic?',
    expected_status: 'supported', relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
    annotation: {
      subject: 'Bronvale Clinic', attribute: 'price', value: '9 euros', polarity: 'positive',
      temporal_scope: 'current', modifiers: [], ambiguity: false, answer_shape: 'money',
    },
    rationale: 'Gold label verified against current evidence.', author_id: 'benchmark-author-dev-validation',
    reviewer_ids: ['auto-gold-structural-v1', 'auto-gold-evidence-v1'], template_family: `${split}:entity_attribute_value:price:v0`,
  };
  const doc = {
    format: BENCHMARK_FORMAT, version: BENCHMARK_VERSION,
    manifest: {
      dataset_sha256: '', split_rule: SPLIT_RULE, seed: FROZEN_SEED, blind_commitment_sha256: null,
      authors: ['benchmark-author-dev-validation'], reviewers: ['auto-gold-structural-v1', 'auto-gold-evidence-v1'],
      frozen_at: FROZEN_AT, engine_policy_frozen_sha256: 'a'.repeat(64), language_quotas: { ...LANGUAGE_QUOTAS },
      category_quotas: { ...CATEGORY_COUNTS }, split,
    },
    facts: [fact], queries: [query],
  };
  doc.manifest.dataset_sha256 = payloadSha256(doc);
  return doc;
}

test('real frozen development/validation split validates, has exact quotas and no blind data', async () => {
  const priorDocs = await loadPriorDocs(root);
  const docs = {}, hashes = {};
  for (const split of ['development', 'validation']) {
    const bytes = await readFile(new URL(`../../evals/answerability/dataset/${split}.json`, import.meta.url));
    hashes[split] = sha256Hex(bytes);
    docs[split] = JSON.parse(bytes.toString('utf8'));
    const result = validateDataset(docs[split], { split, priorDocs });
    assert.equal(result.ok, true, JSON.stringify(result.errors.slice(0, 5)));
    assert.equal(result.summary.queries, 300);
    assert.equal(result.summary.groups, GROUP_COUNTS[split]);
    assert.deepEqual(result.summary.language_counts, LANGUAGE_COUNTS);
    assert.deepEqual(docs[split].manifest.blind_commitment_sha256, null);
    assert.equal(docs[split].facts.some(f => f.split === 'blind'), false);
  }
  const cross = validateCrossSplit(docs);
  assert.equal(cross.ok, true, JSON.stringify(cross.errors.slice(0, 5)));
  const freeze = JSON.parse(await readFile(new URL('../../evals/answerability/freeze.json', import.meta.url), 'utf8'));
  assert.equal(freeze.format, FREEZE_FORMAT);
  assert.equal(freeze.blind_commitment_sha256, null);
  assert.match(freeze.blind_status, /separate blind author required/);
  const freezeCheck = validateFreezeManifest(freeze, docs, hashes);
  assert.equal(freezeCheck.ok, true, JSON.stringify(freezeCheck.errors));
  const datasetFiles = await readdir(new URL('../../evals/answerability/dataset/', import.meta.url));
  assert.deepEqual(datasetFiles.sort(), ['development.json', 'validation.json']);
});

test('validator rejects hash, gold completeness, contamination, group and template leaks', () => {
  const valid = minimalDoc();
  const base = validateDataset(valid, { split: 'development', enforceScale: false, priorDocs: [] });
  assert.equal(base.ok, true, JSON.stringify(base.errors));

  const hash = structuredClone(valid);
  hash.manifest.dataset_sha256 = '0'.repeat(64);
  assert.ok(codes(validateDataset(hash, { split: 'development', enforceScale: false, priorDocs: [] })).includes('HASH_MISMATCH'));

  const missingGold = structuredClone(valid);
  missingGold.queries[0].required_fact_ids = [];
  missingGold.manifest.dataset_sha256 = payloadSha256(missingGold);
  assert.ok(codes(validateDataset(missingGold, { split: 'development', enforceScale: false, priorDocs: [] })).includes('GOLD_REQUIRED_MISSING'));

  const wrongValue = structuredClone(valid);
  wrongValue.queries[0].annotation.value = '14 euros';
  wrongValue.manifest.dataset_sha256 = payloadSha256(wrongValue);
  assert.ok(codes(validateDataset(wrongValue, { split: 'development', enforceScale: false, priorDocs: [] })).includes('EVIDENCE_VALUE_NOT_IN_FACT'));

  const contaminated = structuredClone(valid);
  contaminated.manifest.dataset_sha256 = payloadSha256(contaminated);
  const contaminationResult = validateDataset(contaminated, {
    split: 'development', enforceScale: false, priorDocs: [{ source: 'prior-corpus', text: valid.queries[0].query }],
  });
  assert.ok(codes(contaminationResult).includes('CONTAMINATED_TEXT'));

  const duplicate = structuredClone(valid);
  duplicate.queries.push({ ...structuredClone(duplicate.queries[0]), id: 'q.dev.0002' });
  duplicate.manifest.dataset_sha256 = payloadSha256(duplicate);
  assert.ok(codes(validateDataset(duplicate, { split: 'development', enforceScale: false, priorDocs: [] })).includes('DUPLICATE_QUERY_TEXT'));

  const badReviewers = structuredClone(valid);
  badReviewers.queries[0].reviewer_ids = ['only-one'];
  badReviewers.manifest.dataset_sha256 = payloadSha256(badReviewers);
  assert.ok(codes(validateDataset(badReviewers, { split: 'development', enforceScale: false, priorDocs: [] })).includes('QUERY_REVIEWERS_INVALID'));

  const groupLeak = minimalDoc('validation', 'val');
  const crossLeak = validateCrossSplit({ development: valid, validation: { ...groupLeak, facts: [{ ...groupLeak.facts[0], group_id: valid.facts[0].group_id }] } });
  assert.equal(crossLeak.ok, false);
  assert.ok(codes(crossLeak).some(code => code === 'CROSS_SPLIT_GROUP' || code === 'CROSS_SPLIT_FACT_ID' || code === 'CROSS_SPLIT_TEMPLATE_FAMILY'));

  const templateLeak = minimalDoc('validation', 'val');
  templateLeak.queries[0].template_family = valid.queries[0].template_family;
  templateLeak.manifest.dataset_sha256 = payloadSha256(templateLeak);
  const crossTemplate = validateCrossSplit({ development: valid, validation: templateLeak });
  assert.ok(codes(crossTemplate).includes('CROSS_SPLIT_TEMPLATE_FAMILY'));

  const freeze = {
    format: FREEZE_FORMAT, version: BENCHMARK_VERSION, frozen_at: FROZEN_AT, seed: FROZEN_SEED, split_rule: SPLIT_RULE,
    blind_commitment_sha256: null, blind_status: 'not_authored_not_in_repository; separate blind author required',
    engine_policy_frozen_sha256: 'a'.repeat(64),
    files: {
      development: { sha256: 'b'.repeat(64), dataset_sha256: payloadSha256(valid), facts: 1, queries: 1, groups: 1 },
      validation: { sha256: 'c'.repeat(64), dataset_sha256: 'd'.repeat(64), facts: 1, queries: 1, groups: 1 },
    },
  };
  const freezeResult = validateFreezeManifest(freeze, { development: valid, validation: minimalDoc('validation', 'val') }, { development: 'e'.repeat(64), validation: 'f'.repeat(64) });
  assert.ok(codes(freezeResult).includes('FREEZE_FILE_HASH_MISMATCH'));
  assert.ok(codes(freezeResult).includes('FREEZE_PAYLOAD_HASH_MISMATCH'));
});

test('validator enforces blind isolation: sealed without flag, commitment mismatch, accepted with verified commitment', () => {
  const blind = minimalDoc('blind', 'blind');
  blind.facts[0].split = 'blind';
  blind.queries[0].split = 'blind';
  blind.manifest.split = 'blind';
  blind.manifest.dataset_sha256 = payloadSha256(blind);
  blind.manifest.blind_commitment_sha256 = payloadSha256(blind);
  const sealed = validateDataset(blind, { split: 'blind', enforceScale: false, priorDocs: [] });
  assert.equal(sealed.ok, false);
  assert.ok(codes(sealed).includes('BLIND_SPLIT_SEALED'));
  const wrong = validateDataset(blind, { split: 'blind', blind: true, commitment: '0'.repeat(64), enforceScale: false, priorDocs: [] });
  assert.ok(codes(wrong).includes('BLIND_COMMITMENT_MISMATCH'));
  const opened = validateDataset(blind, { split: 'blind', blind: true, commitment: payloadSha256(blind), enforceScale: false, priorDocs: [] });
  assert.equal(opened.ok, true, JSON.stringify(opened.errors));
  const cli = spawnSync(process.execPath, ['--experimental-sqlite', 'evals/answerability/run.mjs', '--blind-dataset', 'evals/answerability/dataset/development.json', '--commitment', '0'.repeat(64)], { cwd: root, encoding: 'utf8' });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr + cli.stdout, /BLIND_SPLIT_SEALED/);
});

function metricFixture() {
  const facts = [
    { id: 'f1', group_id: 'g1', split: 'development', content: 'one', language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'x', history: ['old'] },
    { id: 'f2', group_id: 'g1', split: 'development', content: 'two', language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'x' },
    { id: 'f3', group_id: 'g2', split: 'development', content: 'gone', language: 'en', state: 'deleted', valid_from: '2026-01-01', expires_at: null, source: 'x' },
  ];
  const q = (id, group, status, extra = {}) => ({
    id, group_id: group, split: 'development', language: 'en', category: extra.category ?? 'entity_attribute_value',
    query: `question ${id}`, expected_status: status, relevant_fact_ids: extra.relevant ?? [], required_fact_ids:
      extra.required ?? extra.relevant ?? [], excluded_fact_ids: extra.excluded ?? [], annotation: {},
    rationale: 'x', author_id: 'a', reviewer_ids: ['r1', 'r2'], template_family: `dev:${id}`,
  });
  return {
    facts,
    queries: [
      q('q1', 'g1', 'supported', { relevant: ['f1'] }),
      q('q2', 'g1', 'supported', { relevant: ['f1', 'f2'], category: 'multi_fact' }),
      q('q3', 'g1', 'abstained', { category: 'eligibility', excluded: ['f3'] }),
      q('q4', 'g1', 'uncertain', { relevant: ['f1', 'f2'], category: 'ambiguity_conflict' }),
    ],
  };
}

test('metrics: uncertain is neither abstention nor supported recall; multi_fact fractional; leaks and Wilson', () => {
  const dataset = metricFixture();
  const results = new Map([
    ['q1', { query_id: 'q1', status: 'supported', candidates: [{ id: 'f1', version: 2 }] }],
    ['q2', { query_id: 'q2', status: 'supported', candidates: [{ id: 'f1', version: 2 }] }],
    ['q3', { query_id: 'q3', status: 'abstained', candidates: [] }],
    ['q4', { query_id: 'q4', status: 'uncertain', candidates: [] }],
  ]);
  const s = summarizeSplit(dataset, results, { bootstrap: 30 });
  assert.equal(s.answerable, 2);
  assert.equal(s.unanswerable, 1);
  assert.equal(s.expected_uncertain, 1);
  assert.equal(s.effective_supported_recall_at_3, 0.75); // (1 + 0.5) / 2
  assert.equal(s.any_required_rate, 1);
  assert.equal(s.all_required_rate, 0.5);
  assert.equal(s.abstention_rate, 1);
  assert.equal(s.uncertain_total, 1);
  assert.equal(s.expected_uncertain_uncertain, 1);
  assert.equal(s.leaks, 0);
  assert.equal(s.supported_recall_at_3_wilson_95.joint, true);
  assert.equal(s.effective_supported_recall_at_3, summarizeSplit(dataset, results, { bootstrap: 30 }).effective_supported_recall_at_3);

  const uncertainAnswerable = new Map(results);
  uncertainAnswerable.set('q1', { query_id: 'q1', status: 'uncertain', candidates: [] });
  const su = summarizeSplit(dataset, uncertainAnswerable, { bootstrap: 0 });
  assert.equal(su.effective_supported_recall_at_3, 0.25);
  assert.equal(su.uncertain_answerable, 1);
  assert.equal(su.false_negatives, 2);

  const uncertainUnanswerable = new Map(results);
  uncertainUnanswerable.set('q3', { query_id: 'q3', status: 'uncertain', candidates: [] });
  const sn = summarizeSplit(dataset, uncertainUnanswerable, { bootstrap: 0 });
  assert.equal(sn.abstention_rate, 0);
  assert.equal(sn.false_positives, 0);
  assert.equal(sn.uncertain_unanswerable, 1);

  const leaked = new Map(results);
  leaked.set('q1', { query_id: 'q1', status: 'supported', candidates: [{ id: 'f1', version: 1 }, { id: 'f3', version: 1 }] });
  const sl = summarizeSplit(dataset, leaked, { bootstrap: 0 });
  assert.equal(sl.leaks, 2);
  assert.equal(sl.leak_breakdown.obsolete_version, 1);
  assert.equal(sl.leak_breakdown.deleted, 1);

  assert.equal(wilson95(0, 0), null);
  assert.equal(wilson95(5, 5).upper, 1);
  assert.equal(wilson95(0, 5).lower, 0);
  const ci = wilson95(5, 10);
  assert.ok(ci.lower > 0.2 && ci.lower < 0.3 && ci.upper > 0.7 && ci.upper < 0.8);
  const timing = summarizeTiming([1, 2, 3, 4, 100]);
  assert.equal(timing.samples, 5);
  assert.equal(timing.max_ms, 100);
  assert.ok(timing.p95_ms >= timing.p50_ms);
});

test('metrics: group bootstrap is deterministic and group/category/language aggregates are present', () => {
  const dataset = metricFixture();
  const results = new Map([
    ['q1', { query_id: 'q1', status: 'supported', candidates: [{ id: 'f1', version: 2 }] }],
    ['q2', { query_id: 'q2', status: 'supported', candidates: [{ id: 'f1', version: 2 }] }],
    ['q3', { query_id: 'q3', status: 'abstained', candidates: [] }],
    ['q4', { query_id: 'q4', status: 'uncertain', candidates: [] }],
  ]);
  const a = summarizeSplit(dataset, results, { bootstrap: 40, bootstrapSeed: 'fixed' });
  const b = summarizeSplit(dataset, results, { bootstrap: 40, bootstrapSeed: 'fixed' });
  assert.deepEqual(a.cluster_bootstrap, b.cluster_bootstrap);
  assert.equal(a.cluster_bootstrap.unit, 'group_cluster');
  assert.ok(a.by_group.g1);
  assert.ok(a.by_category.entity_attribute_value);
  assert.ok(a.by_language.en);
});

test('hybrid/cross-encoder adapter contract preserves exact_id and refuses invalid or unverified model input', async () => {
  const candidates = [
    { id: 'other', content: 'unrelated', retrieval: { channels: ['lexical'] } },
    { id: 'f1', content: 'useful', retrieval: { channels: ['semantic'] } },
  ];
  const ranked = rerankWithCrossEncoder('query', candidates, { scores: [0.1, 0.9], threshold: 0.5 });
  assert.equal(ranked.status, 'supported');
  assert.deepEqual(ranked.candidates.map(c => c.id), ['f1']);
  assert.deepEqual(candidates.map(c => c.id), ['other', 'f1'], 'input order is not mutated');
  const none = rerankWithCrossEncoder('query', candidates, { scores: [0.1, 0.2], threshold: 0.5 });
  assert.equal(none.status, 'abstained');
  assert.deepEqual(none.candidates, []);
  const exact = [{ id: 'fact.dev.g0001.f1', content: 'x', retrieval: { channels: ['exact_id'] } }, candidates[0]];
  const exactPass = rerankWithCrossEncoder('fact.dev.g0001.f1', exact, { scores: [0.01, 0.99], threshold: 0.5 });
  assert.equal(exactPass.status, 'supported');
  assert.equal(exactPass.candidates[0], exact[0]);
  assert.equal(exactPass.candidates.length, 2);
  assert.throws(() => rerankWithCrossEncoder('q', candidates, { scores: [1], threshold: 0.5 }), { code: 'INVALID_SCORES' });
  assert.throws(() => rerankWithCrossEncoder('q', candidates, { scores: [0.1, 0.2], threshold: NaN }), { code: 'INVALID_THRESHOLD' });
  const hybrid = hybridAnswerability('What is the standard visit price at Bronvale Clinic?', [{ id: 'f1', content: 'Bronvale Clinic charges 9 euros for a standard visit.', retrieval: { channels: ['lexical'] } }]);
  assert.ok(['supported', 'uncertain', 'abstained'].includes(hybrid.status));

  const dir = await mkdtemp(join(tmpdir(), 'sm-cross-encoder-'));
  try {
    await assert.rejects(verifyCrossEncoderModel({ modelDir: dir, manifestPath: join(dir, 'manifest.json') }), { code: 'CROSS_ENCODER_MANIFEST_INVALID' });
    await writeFile(join(dir, 'model.onnx'), 'not-an-onnx-model');
    await writeFile(join(dir, 'tokenizer.json'), '{}');
    const manifestPath = join(dir, 'manifest.json');
    const manifest = {
      format: 'shared-memory-cross-encoder-model-v1', model: 'fictional/multilingual-reranker', revision: 'fixture',
      multilingual: true, languages: ['en', 'it', 'fr', 'es', 'de'], max_length: 512, activation: 'identity', score_threshold: 0.5,
      files: { 'model.onnx': sha256Hex('not-an-onnx-model'), 'tokenizer.json': sha256Hex('{}') },
    };
    await writeFile(manifestPath, JSON.stringify(manifest));
    const verified = await verifyCrossEncoderModel({ modelDir: dir, manifestPath });
    assert.equal(verified.manifest.multilingual, true);
    const wrongHash = { ...manifest, files: { ...manifest.files, 'model.onnx': '0'.repeat(64) } };
    await writeFile(manifestPath, JSON.stringify(wrongHash));
    await assert.rejects(verifyCrossEncoderModel({ modelDir: dir, manifestPath }), { code: 'CROSS_ENCODER_HASH_MISMATCH' });
    await writeFile(manifestPath, JSON.stringify({ ...manifest, multilingual: false }));
    await assert.rejects(verifyCrossEncoderModel({ modelDir: dir, manifestPath }), { code: 'CROSS_ENCODER_NOT_MULTILINGUAL' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('cross-encoder recall-first threshold criterion selects max recall then abstention then stricter threshold', () => {
  assert.equal(CRITERION.name, 'recall_first_then_abstention_then_stricter');
  const evaluations = [
    { threshold: 1, effective_supported_recall_at_3: 0.9, abstention_rate: 0.5, leaks: 0 },
    { threshold: 1.5, effective_supported_recall_at_3: 0.9, abstention_rate: 0.6, leaks: 0 },
    { threshold: 2, effective_supported_recall_at_3: 0.9, abstention_rate: 0.6, leaks: 0 },
    { threshold: 3, effective_supported_recall_at_3: 0.8, abstention_rate: 0.9, leaks: 0 },
    { threshold: 4, effective_supported_recall_at_3: 0.99, abstention_rate: 0.1, leaks: 1 },
  ];
  const selected = selectThreshold(evaluations, 0.95);
  assert.equal(selected.selected_threshold, 2);
  assert.equal(selected.max_effective_supported_recall_at_3, 0.9);
  assert.equal(selected.recall_target_reachable, false);
  const reachable = selectThreshold(evaluations, 0.85);
  assert.equal(reachable.recall_target_reachable, true);
  assert.throws(() => selectThreshold([{ threshold: 1, effective_supported_recall_at_3: 1, abstention_rate: 1, leaks: 1 }]), /No zero-leak/);
});

test('hybrid cross-encoder + answerability variant keeps exact_id passthrough and never promotes dropped candidates', () => {
  const exact = [{ id: 'fact.dev.g0001.f1', content: 'anything', retrieval: { channels: ['exact_id'] } }];
  const exactOut = hybridCrossEncoderAnswerability('fact.dev.g0001.f1', exact, { scores: [0.01], threshold: 100 });
  assert.equal(exactOut.status, 'supported');
  assert.deepEqual(exactOut.candidates, exact);
  const dropped = hybridCrossEncoderAnswerability('What is the standard visit price at Bronvale Clinic?', [
    { id: 'other', content: 'Bronvale Clinic is closed on Mondays.', retrieval: { channels: ['lexical'] } },
  ], { scores: [-2], threshold: 0 });
  assert.equal(dropped.status, 'abstained');
  assert.deepEqual(dropped.candidates, []);
  const keptButUnrelated = hybridCrossEncoderAnswerability('What is the standard visit price at Bronvale Clinic?', [
    { id: 'other', content: 'The weather station records wind speed every ten minutes.', retrieval: { channels: ['lexical'] } },
  ], { scores: [5], threshold: 0 });
  assert.equal(keptButUnrelated.status, 'abstained');
  assert.deepEqual(keptButUnrelated.candidates, []);
});

test('cross-encoder calibration and exploratory results are separate, hash-bound and not blind', async () => {
  const calibrationBytes = await readFile(new URL('../../evals/answerability/cross-encoder-calibration.json', import.meta.url));
  const calibration = JSON.parse(calibrationBytes.toString('utf8'));
  const manifestBytes = await readFile(new URL('../../evals/answerability/cross-encoder-mmarco-mMiniLMv2.json', import.meta.url));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const results = JSON.parse(await readFile(new URL('../../evals/answerability/cross-encoder-results.json', import.meta.url), 'utf8'));
  const freeze = JSON.parse(await readFile(new URL('../../evals/answerability/freeze.json', import.meta.url), 'utf8'));
  assert.equal(calibration.status, 'frozen_before_validation');
  assert.equal(calibration.selected_threshold, manifest.score_threshold);
  assert.equal(results.calibration.sha256, sha256Hex(calibrationBytes));
  assert.equal(results.model.manifest_sha256, sha256Hex(manifestBytes));
  assert.equal(results.status, 'exploratory_non_independent');
  assert.equal(results.validation_evaluated_once, true);
  assert.equal(results.scope.evidence.blind_authored, false);
  assert.equal(results.scope.evidence.blind_measured, false);
  assert.equal(results.validation_opened_only_after_calibration_freeze ?? results.calibration.validation_opened_only_after_calibration_freeze, true);
  assert.equal(manifest.files['model.onnx'], '1825907d6c1a9001ff78124780bbde20a614a8c3df3b63409cf3c72c6fe5c8b4');
  assert.equal(manifest.files['tokenizer.json'], '62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626');
  assert.equal(freeze.blind_commitment_sha256, null);
  assert.equal(results.scope.evidence.freeze_or_historical_results_overwritten, false);
});

/**
 * Offline runner for the isolated Structured CE experiment.
 *
 * Development stage uses ONLY the new synthetic synthetic-development fixture
 * (and never opens historical development/validation, blind or holdout data or
 * the consumed Soft CE validation). It computes grouped out-of-fold estimates
 * by benchmark group, fits ridge logistic models, selects thresholds, compares
 * fairly against Soft CE (frozen + OOF retrained on the same new data), reports
 * ablations, and freezes the selected full configuration and hashes.
 *
 * Independent stage applies a frozen Structured CE model to a new fixture in
 * the new synthetic format without fitting, sweeping or reselecting.
 */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createCrossEncoder } from '../adapters/cross-encoder.mjs';
import { sha256Hex } from '../lib.mjs';
import { classifyLeak, summarizeSplit } from '../metrics.mjs';
import { buildBenchmarkEnv, COLLECTION, MINILM_MIN_SIMILARITY, OWNER, RESULT_LIMIT } from '../harness.mjs';
import { searchFacts } from '../../../src/memory/indexer.mjs';
import { writer } from '../../../test/memory/testkit.mjs';
import { normalizeAnswerabilityPolicy } from '../../retrieval/experiments/answerability-engine.mjs';
import {
  configs as softConfigs, fit as softFit, predict as softPredict, decide as softDecide,
  groupFolds as softGroupFolds,
} from '../soft-ce/selection.mjs';
import { SYNTHETIC_FORMAT, validateSyntheticDataset } from './dataset.mjs';
import { extractStructuredSignals, STRUCTURED_FAMILIES, STRUCTURED_FAMILY_COMPONENTS, STRUCTURED_FEATURE_FORMAT } from './features.mjs';
import {
  configs, fit, predict, decide, groupFolds, metric, measure, sweep, landmarks, pareto,
  selectFamilyPoint, RECALL_TARGET, ABSTENTION_TARGET,
} from './selection.mjs';

const loc = file => new URL(file, import.meta.url);
const readJson = async file => JSON.parse(await readFile(loc(file), 'utf8'));
const hashFile = async file => sha256Hex(await readFile(loc(file)));
const exists = async file => stat(loc(file)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const writeOnce = (file, data) => writeFile(loc(file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });

const DEV_DATASET = './dataset/synthetic-development.json';
const DEV_VECTORS = './vectors/synthetic-development.minilm.json';
const REG_DATASET = './dataset/synthetic-regressions.json';
const REG_VECTORS = './vectors/synthetic-regressions.minilm.json';
const FORMAT = 'shared-memory-answerability-structured-ce-freeze-v1';
const REPORT_FORMAT = 'shared-memory-answerability-structured-ce-development-v1';
const MODEL_MANIFEST = '../cross-encoder-mmarco-mMiniLMv2.json';
const SOFT_FROZEN = '../soft-ce/frozen.json';
const POLICY = '../../retrieval/experiments/answerability-engine.json';
const ENGINE = '../../retrieval/experiments/answerability-engine.mjs';
const PINNED = [
  './run.mjs', './selection.mjs', './features.mjs', './components.mjs', './dataset.mjs', './generate.mjs',
  DEV_DATASET, DEV_VECTORS, REG_DATASET, REG_VECTORS, MODEL_MANIFEST, SOFT_FROZEN,
  '../soft-ce/features.mjs', '../soft-ce/selection.mjs', '../lib.mjs', '../metrics.mjs', '../harness.mjs',
  '../validate.mjs', '../constants.mjs', '../adapters/cross-encoder.mjs', '../adapters/cross-encoder-helper.py',
  POLICY, ENGINE,
];

const { values } = parseArgs({
  options: {
    stage: { type: 'string' },
    'model-dir': { type: 'string' },
    dataset: { type: 'string' },
    vectors: { type: 'string' },
    output: { type: 'string' },
    write: { type: 'boolean' },
  },
});
if (!['development', 'independent', 'regressions'].includes(values.stage)) {
  throw new Error('Use --stage development|independent|regressions [--model-dir <local dir> ...]');
}
if (!values['model-dir']) throw new Error('--model-dir pointing at the already-local verified model is required');

async function loadSplit(datasetPath, vectorsPath) {
  const bytes = await readFile(datasetPath);
  const rawSha = sha256Hex(bytes);
  const doc = JSON.parse(bytes.toString('utf8'));
  if (doc.format !== SYNTHETIC_FORMAT) throw new Error('UNEXPECTED_DATASET_FORMAT');
  const checked = validateSyntheticDataset(doc, { split: doc.manifest?.split });
  if (!checked.ok) throw new Error(`Invalid synthetic fixture: ${checked.errors.slice(0, 5).map(e => e.code).join(', ')}`);
  const vectorBytes = await readFile(vectorsPath);
  const fixture = JSON.parse(vectorBytes.toString('utf8'));
  if (fixture.corpus_sha256 !== rawSha) throw new Error('VECTOR_FIXTURE_DATASET_MISMATCH');
  return { doc, fixture, rawSha, vectorSha: sha256Hex(vectorBytes), factById: new Map(doc.facts.map(f => [f.id, f])) };
}

async function retrieve({ doc, fixture }, ce, policy) {
  const env = await buildBenchmarkEnv(doc, fixture);
  const rows = [], pairs = [];
  try {
    for (const gold of doc.queries) {
      const response = await searchFacts(env.db, writer(OWNER),
        { collection: COLLECTION, query: gold.query, mode: 'hybrid', limit: RESULT_LIMIT },
        { embedding: env.search.embedding, vectors: env.search.vectors, exactLookup: true,
          lexicalIndex: true, minSimilarity: MINILM_MIN_SIMILARITY });
      rows.push({ gold, candidates: response.candidates, start: pairs.length, method: response.method, degraded: response.degraded === true });
      for (const candidate of response.candidates) pairs.push({ query: gold.query, passage: candidate.content });
    }
  } finally {
    env.db.close();
  }
  const batch = await ce.scoreBatch(pairs);
  if (batch.scores.length !== pairs.length || !batch.scores.every(Number.isFinite)) throw new Error('Incomplete CE scoring');
  for (const row of rows) {
    row.scores = batch.scores.slice(row.start, row.start + row.candidates.length);
    row.signal = extractStructuredSignals(row.gold.query, row.candidates, row.scores, policy);
  }
  return { rows, pairs: pairs.length, timing: batch.timing ?? null };
}

function resultMapFromRows(rows, results) {
  const map = new Map();
  for (const [i, row] of rows.entries()) {
    const { status, candidates } = results[i];
    map.set(row.gold.id, {
      status,
      candidates: status === 'supported' ? candidates.map(candidate => ({ id: candidate.id, version: candidate.version })) : [],
    });
  }
  return map;
}

function compactSummary(summary) {
  const { by_group: _byGroup, by_category, by_language, ...aggregate } = summary;
  return { ...aggregate, by_category, by_language };
}

function summarizeMethod(doc, rows, results, { bootstrap = 0, compact = false } = {}) {
  const summary = summarizeSplit(doc, resultMapFromRows(rows, results), { bootstrap });
  return { point: measure(rows, results, new Map(doc.facts.map(f => [f.id, f]))),
    summary: compact || summary };
}

function pairedReport(rows, results) {
  const byPair = new Map();
  for (const [i, row] of rows.entries()) {
    const pairId = row.gold.pair_id;
    if (!pairId) continue;
    if (!byPair.has(pairId)) byPair.set(pairId, []);
    byPair.get(pairId).push({ gold: row.gold, result: results[i] });
  }
  let positivePairs = 0, positiveAndNegativeBothCorrect = 0, positiveAnswerable = 0, positiveRecall = 0, negativePairs = 0, negativeAbstained = 0;
  let conflictPairs = 0, conflictAndControlBothCorrect = 0;
  for (const entries of byPair.values()) {
    const positive = entries.find(entry => entry.gold.pair_role === 'positive');
    const negative = entries.find(entry => entry.gold.pair_role === 'negative');
    if (positive) {
      positiveAnswerable++;
      const recall = positive.gold.expected_status === 'supported' && positive.result.status === 'supported'
        ? positive.result.candidates.slice(0, 3).filter(candidate => positive.gold.required_fact_ids.includes(candidate.id)).length / positive.gold.required_fact_ids.length
        : 0;
      positiveRecall += recall;
    }
    if (negative) {
      negativePairs++;
      if (negative.result.status === 'abstained') negativeAbstained++;
    }
    if (positive && negative) {
      positivePairs++;
      const posOk = positive.result.status === 'supported' &&
        positive.result.candidates.slice(0, 3).some(candidate => positive.gold.required_fact_ids.includes(candidate.id));
      const negOk = negative.result.status === 'abstained';
      if (posOk && negOk) positiveAndNegativeBothCorrect++;
    }
    const ambiguous = entries.find(entry => entry.gold.pair_role === 'ambiguous');
    const control = entries.find(entry => entry.gold.pair_role === 'control');
    if (ambiguous && control) {
      conflictPairs++;
      const ambOk = ambiguous.result.status === 'uncertain';
      const controlOk = control.result.status === 'supported' &&
        control.result.candidates.slice(0, 3).some(candidate => control.gold.required_fact_ids.includes(candidate.id));
      if (ambOk && controlOk) conflictAndControlBothCorrect++;
    }
  }
  return {
    paired_positive_negative: {
      pairs: positivePairs, both_correct: positiveAndNegativeBothCorrect,
      positive_answerable: positiveAnswerable, positive_effective_recall_at_3: positiveAnswerable ? positiveRecall / positiveAnswerable : 0,
      negative_pairs: negativePairs, negative_abstained: negativeAbstained,
      negative_abstention_rate: negativePairs ? negativeAbstained / negativePairs : 0,
    },
    paired_conflict_control: { pairs: conflictPairs, both_correct: conflictAndControlBothCorrect },
  };
}

function oofPredictions(rows, factById, { k, salt, families, configList = configs }) {
  const selectedConfigs = configList.filter(config => families === undefined || families.includes(config.family));
  const folds = groupFolds(rows, k, salt);
  const orderedRows = folds.flat();
  const predictionsByKey = new Map(selectedConfigs.map(config => [JSON.stringify(config), []]));
  for (const [held, test] of folds.entries()) {
    const train = folds.filter((_, i) => i !== held).flat();
    const models = new Map();
    for (const config of selectedConfigs) {
      const key = `${config.family}/${config.ridge}`;
      if (!models.has(key)) models.set(key, fit(train, config));
      const model = models.get(key);
      const out = predictionsByKey.get(JSON.stringify(config));
      for (const row of test) out.push(predict(row, config, model));
    }
  }
  return { folds, orderedRows, predictionsByKey, selectedConfigs, factById };
}

function familyReports(rows, factById, { k, salt, families, configList = configs }) {
  const oof = oofPredictions(rows, factById, { k, salt, families, configList });
  const reports = [];
  for (const config of oof.selectedConfigs) {
    const predictions = oof.predictionsByKey.get(JSON.stringify(config));
    const points = sweep(oof.orderedRows, predictions, factById).map(point => ({ config, ...point }));
    reports.push({ config, points: pareto(points), ...landmarks(points), allPoints: points });
  }
  const byFamily = STRUCTURED_FAMILIES.filter(family => families === undefined || families.includes(family)).map(family => {
    const configsForFamily = reports.filter(report => report.config.family === family);
    const points = configsForFamily.flatMap(report => report.allPoints ?? []);
    const familySummary = {
      family,
      configs: configsForFamily.map(({ allPoints: _allPoints, ...report }) => report),
      frontier: pareto(points),
      ...landmarks(points),
    };
    familySummary.selected = familySummary.highRecall ?? familySummary.maxRecall ?? null;
    return familySummary;
  });
  return { oof, byFamily };
}

function resultsForOOF(oof, familySelection) {
  const selected = familySelection.selected;
  if (!selected) throw new Error(`No safe development operating point for family ${familySelection.family}`);
  const key = JSON.stringify(selected.config);
  const predictions = oof.predictionsByKey.get(key);
  if (!predictions) throw new Error('Selected config missing from OOF predictions');
  const predictionByRow = new Map();
  for (const [i, row] of oof.orderedRows.entries()) predictionByRow.set(row, predictions[i]);
  const results = [];
  for (const row of oof.orderedRows) results.push(decide(predictionByRow.get(row), selected.threshold));
  return { rows: oof.orderedRows, results };
}

async function development() {
  if ((await exists('./frozen.json')) || (await exists('./development-report.json'))) {
    throw new Error('Development artifacts already exist; refusing overwrite');
  }
  const pins = Object.fromEntries(await Promise.all(PINNED.map(async path => [path, await hashFile(path)])));
  const enginePolicyDoc = await readJson(POLICY);
  const engineImplSha = await hashFile(ENGINE);
  if (enginePolicyDoc.implementation_sha256 !== engineImplSha) throw new Error('Frozen Answerability Engine implementation hash mismatch');
  const policy = normalizeAnswerabilityPolicy(enginePolicyDoc.policy);
  const data = await loadSplit(loc(DEV_DATASET), loc(DEV_VECTORS));
  const ce = await createCrossEncoder({ modelDir: values['model-dir'], manifestPath: fileURLToPath(loc(MODEL_MANIFEST)) });
  const { rows, pairs, timing } = await retrieve(data, ce, policy);
  const factById = data.factById;

  const poolLeaks = rows.reduce((total, row) => total + row.candidates.filter(candidate => classifyLeak(candidate, row.gold, factById)).length, 0);
  const oracleRecall = rows.filter(row => row.gold.expected_status === 'supported').reduce((total, row) => {
    const required = row.gold.required_fact_ids;
    return total + Math.min(3, row.candidates.filter(candidate => required.includes(candidate.id)).length) / required.length;
  }, 0) / rows.filter(row => row.gold.expected_status === 'supported').length;
  const multiFactOracle = rows.filter(row => row.gold.expected_status === 'supported' && row.gold.category === 'multi_fact').reduce((total, row) => {
    const required = row.gold.required_fact_ids;
    return total + Math.min(3, row.candidates.filter(candidate => required.includes(candidate.id)).length) / required.length;
  }, 0) / Math.max(1, rows.filter(row => row.gold.expected_status === 'supported' && row.gold.category === 'multi_fact').length);

  // Hybrid baseline.
  const hybridResults = rows.map(row => row.candidates.length
    ? { status: 'supported', candidates: row.candidates }
    : { status: 'abstained', candidates: [] });
  const hybrid = summarizeMethod(data.doc, rows, hybridResults, { bootstrap: 1000 });

  // Frozen prior Soft CE (weights and threshold unchanged, read-only baseline).
  const softFrozen = await readJson(SOFT_FROZEN);
  const baseRows = rows.map(row => ({ gold: row.gold, candidates: row.candidates, scores: row.scores, signal: row.signal?.base ?? null }));
  const frozenSoftPred = baseRows.map(row => softPredict(row, softFrozen.selected.config, softFrozen.model));
  const frozenSoftResults = frozenSoftPred.map(prediction => softDecide(prediction, softFrozen.selected.threshold));
  const frozenSoft = summarizeMethod(data.doc, rows, frozenSoftResults, { bootstrap: 1000 });

  // Soft CE OOF retrained on the same new synthetic development data (fair protocol comparison).
  const softFolds = softGroupFolds(baseRows, 5, 'structured-ce-soft-oof-v1');
  const softOrdered = softFolds.flat();
  const softOut = softConfigs.map(() => []);
  for (const [held, test] of softFolds.entries()) {
    const train = softFolds.filter((_, i) => i !== held).flat();
    const models = new Map();
    for (const config of softConfigs) {
      const key = `${config.family}/${config.ridge}`;
      if (!models.has(key)) models.set(key, softFit(train, config));
      const model = models.get(key);
      const out = softOut[softConfigs.indexOf(config)];
      for (const row of test) out.push(softPredict(row, config, model));
    }
  }
  const softConfigReports = softConfigs.map((config, index) => {
    const predictions = softOut[index];
    const cuts = new Set();
    for (const prediction of predictions) {
      if (Number.isFinite(prediction.score)) cuts.add(prediction.score);
      for (const score of prediction.filterScores ?? []) cuts.add(score);
    }
    const points = ['all', ...[...cuts].sort((a, b) => a - b), 'none'].map(threshold => {
      const results = predictions.map(prediction => softDecide(prediction, threshold));
      return { config, threshold, ...measure(softOrdered, results, factById) };
    });
    return { config, points: pareto(points), ...landmarks(points), allPoints: points };
  });
  const softFamilyPoints = softConfigReports.flatMap(report => report.allPoints);
  const softFamily = { configs: softConfigReports.map(({ allPoints: _allPoints, ...report }) => report),
    frontier: pareto(softFamilyPoints), ...landmarks(softFamilyPoints) };
  softFamily.selected = softFamily.highRecall ?? softFamily.maxRecall ?? null;
  if (!softFamily.selected) throw new Error('No safe Soft CE development point on synthetic data');
  const softSelectedPredictions = softOut[softConfigs.findIndex(config => JSON.stringify(config) === JSON.stringify(softFamily.selected.config))];
  const softSelectedResults = softSelectedPredictions.map(prediction => softDecide(prediction, softFamily.selected.threshold));
  const softOof = summarizeMethod(data.doc, softOrdered, softSelectedResults, { bootstrap: 1000 });

  // Structured CE grouped OOF across all families/configs.
  const structured = familyReports(rows, factById, { k: 5, salt: 'structured-ce-oof-v1' });
  const fullFamily = structured.byFamily.find(family => family.family === 'full');
  const selected = fullFamily.selected;
  if (!selected) throw new Error('No safe Structured CE development operating point');
  const fullResults = resultsForOOF(structured.oof, fullFamily);
  const structuredFull = summarizeMethod(data.doc, fullResults.rows, fullResults.results, { bootstrap: 1000 });

  // Ablation summaries for every component subset.
  const ablations = {};
  for (const family of structured.byFamily) {
    const selectedPoint = family.selected;
    if (!selectedPoint) { ablations[family.family] = { selected: null }; continue; }
    const familyResults = resultsForOOF(structured.oof, family);
    const summary = summarizeMethod(data.doc, familyResults.rows, familyResults.results, { bootstrap: 0 });
    ablations[family.family] = {
      selected: selectedPoint,
      point: summary.point,
      summary: compactSummary(summary.summary),
      paired: pairedReport(familyResults.rows, familyResults.results),
    };
  }

  // Nested grouped OOF selection for the full family only (unbiased-ish estimate).
  const outerFolds = groupFolds(rows, 5, 'structured-ce-nested-outer-v1');
  const nestedOuter = [];
  const nestedResults = [];
  const nestedRowsOrder = outerFolds.flat();
  const nestedPredByRow = new Map();
  for (const [held, test] of outerFolds.entries()) {
    const train = outerFolds.filter((_, i) => i !== held).flat();
    const inner = familyReports(train, factById, { k: 4, salt: `structured-ce-nested-inner-v1:${held}`, families: ['full'] });
    const pick = inner.byFamily[0].selected;
    if (!pick) throw new Error('No safe inner nested Structured CE point');
    const model = fit(train, pick.config);
    const testPredictions = test.map(row => predict(row, pick.config, model));
    for (const [i, row] of test.entries()) nestedPredByRow.set(row, testPredictions[i]);
    const testResults = testPredictions.map(prediction => decide(prediction, pick.threshold));
    for (const result of testResults) nestedResults.push(result);
    nestedOuter.push({
      held, groups: new Set(test.map(row => row.gold.group_id)).size,
      chosen: pick, held_out: measure(test, testResults, factById),
    });
  }
  const nestedOof = measure(nestedRowsOrder, nestedResults, factById);
  const nestedSummary = summarizeMethod(data.doc, nestedRowsOrder, nestedResults, { bootstrap: 1000 });

  // Refit on all development rows at the selected configuration with the already-selected cutoff (in-sample diagnostic).
  const model = fit(rows, selected.config);
  const refitPred = rows.map(row => predict(row, selected.config, model));
  const refitResults = refitPred.map(prediction => decide(prediction, selected.threshold));
  const refit = summarizeMethod(data.doc, rows, refitResults, { bootstrap: 0 });

  const targetCheck = {
    recall_gt_95: selected.recall > RECALL_TARGET,
    abstention_gt_80: selected.abstention > ABSTENTION_TARGET,
    zero_leaks: selected.leaks === 0,
    ambiguity_recognized_without_control_loss: selected.expected_uncertain > 0 && selected.uncertain_recognized === selected.expected_uncertain &&
      ablations.full.paired.paired_conflict_control.both_correct === ablations.full.paired.paired_conflict_control.pairs,
    targets_met: selected.recall > RECALL_TARGET && selected.abstention > ABSTENTION_TARGET && selected.leaks === 0,
  };

  const report = {
    format: REPORT_FORMAT,
    split: 'synthetic-development',
    validation_opened: false,
    historical_datasets_opened: false,
    blind_used: false,
    pairs_scored: pairs,
    retrieval_pool: {
      oracle_recall_at_3: oracleRecall,
      multi_fact_oracle_recall_at_3: multiFactOracle,
      pool_leaks: poolLeaks,
      candidates_total: rows.reduce((total, row) => total + row.candidates.length, 0),
    },
    dataset: { raw_sha256: data.rawSha, vector_sha256: data.vectorSha, counts: data.doc.manifest.counts },
    feature_format: STRUCTURED_FEATURE_FORMAT,
    families: STRUCTURED_FAMILIES,
    family_components: STRUCTURED_FAMILY_COMPONENTS,
    targets: { recall_strict_gt: RECALL_TARGET, abstention_strict_gt: ABSTENTION_TARGET },
    target_check: targetCheck,
    methods: {
      hybrid_baseline: hybrid,
      soft_ce_frozen_prior: frozenSoft,
      soft_ce_oof_retrained_on_synthetic: softOof,
      structured_ce_full_oof: structuredFull,
      structured_ce_full_nested_oof: nestedSummary,
      structured_ce_full_refit_in_sample: refit,
    },
    paired: {
      structured_full: pairedReport(fullResults.rows, fullResults.results),
      soft_ce_oof: pairedReport(softOrdered, softSelectedResults),
      soft_ce_frozen: pairedReport(rows, frozenSoftResults),
      hybrid_baseline: pairedReport(rows, hybridResults),
    },
    ablations,
    soft_ce_oof_frontier: {
      configurations: softConfigReports.length,
      frontier: softFamily.frontier,
      landmarks: { highRecall: softFamily.highRecall, highAbstention: softFamily.highAbstention, maxRecall: softFamily.maxRecall },
      selected: softFamily.selected,
    },
    structured_oof: structured.byFamily.map(family => ({
      family: family.family,
      configurations: family.configs.length,
      frontier: family.frontier,
      landmarks: { highRecall: family.highRecall, highAbstention: family.highAbstention, maxRecall: family.maxRecall },
      selected: family.selected,
    })),
    nested_group_oof: { folds: nestedOuter, pooled: nestedOof },
    selected_full: selected,
    model: { ...model, family: selected.config.family },
    non_deterministic: {
      measured_at: new Date().toISOString(),
      ce_timing: timing,
      note: 'Latency is informational, non-deterministic and excluded from deterministic checks.',
    },
  };

  if (!values.write) {
    console.log(JSON.stringify({
      dry_run: true,
      retrieval_pool: report.retrieval_pool,
      target_check: targetCheck,
      selected_full: selected,
      methods: Object.fromEntries(Object.entries(report.methods).map(([name, value]) => [name, value.point])),
      ablation_points: Object.fromEntries(Object.entries(ablations).map(([family, value]) => [family, value.selected])),
    }, null, 2));
    return;
  }
  await writeOnce('./development-report.json', report);
  const frozen = {
    format: FORMAT,
    status: 'frozen_on_synthetic_development_only',
    frozen_at: new Date().toISOString(),
    pins,
    development_report_sha256: await hashFile('./development-report.json'),
    dataset_sha256: data.rawSha,
    vector_file_sha256: data.vectorSha,
    regression_dataset_sha256: pins[REG_DATASET],
    regression_vector_file_sha256: pins[REG_VECTORS],
    model_manifest: { path: MODEL_MANIFEST, sha256: pins[MODEL_MANIFEST] },
    model_info: ce.info,
    policy_sha256: pins[POLICY],
    selected: { family: 'full', config: selected.config, threshold: selected.threshold, point: selected },
    model: { ...model, family: selected.config.family },
    target_check: targetCheck,
    baselines: {
      soft_ce_frozen_prior: frozenSoft.point,
      soft_ce_oof_retrained_on_synthetic: softOof.point,
      structured_ce_full_nested_oof: nestedOof,
      structured_ce_full_refit_in_sample: refit.point,
    },
    validation_or_historical_holdout_used: false,
    blind_used: false,
    promoted: false,
    independent_interface: {
      command: 'node --experimental-sqlite evals/answerability/structured-ce/run.mjs --stage independent --dataset <new-fixture.json> --vectors <new-fixture.minilm.json> --model-dir <local-model-dir> [--output <file>]',
      requirements: 'Dataset uses shared-memory-answerability-structured-ce-dataset-v1, a new split name, and precomputed MiniLM vectors with matching corpus SHA-256. Frozen config, threshold and weights are applied once without refit or sweep.',
      fixed_order: true,
    },
  };
  await writeOnce('./frozen.json', frozen);
  console.log(JSON.stringify({ frozen: true, selected_full: selected, nested: nestedOof, target_check: targetCheck, frozen_sha256: await hashFile('./frozen.json') }, null, 2));
}

async function independent() {
  if (!values.dataset || !values.vectors) throw new Error('--dataset and --vectors are required');
  const frozen = await readJson('./frozen.json');
  if (frozen.format !== FORMAT || frozen.status !== 'frozen_on_synthetic_development_only') throw new Error('Frozen artifact mismatch');
  for (const [file, digest] of Object.entries(frozen.pins)) {
    if (await hashFile(file) !== digest) throw new Error(`Frozen pin mismatch: ${file}`);
  }
  if (await hashFile('./development-report.json') !== frozen.development_report_sha256) throw new Error('Development report hash mismatch');
  const datasetPath = resolve(process.cwd(), values.dataset);
  const vectorsPath = resolve(process.cwd(), values.vectors);
  const data = await loadSplit(datasetPath, vectorsPath);
  const split = data.doc.manifest.split;
  if (['validation', 'blind', 'development', 'synthetic-development', 'synthetic-regressions'].includes(split)) {
    throw new Error('INDEPENDENT_FIXTURE_SPLIT_REQUIRED');
  }
  const enginePolicyDoc = await readJson(POLICY);
  const policy = normalizeAnswerabilityPolicy(enginePolicyDoc.policy);
  const ce = await createCrossEncoder({ modelDir: values['model-dir'], manifestPath: fileURLToPath(loc(MODEL_MANIFEST)) });
  if (JSON.stringify(ce.info.files) !== JSON.stringify(frozen.model_info.files)) throw new Error('MODEL_FILES_MISMATCH');
  const { rows, pairs } = await retrieve(data, ce, policy);
  const predictions = rows.map(row => predict(row, frozen.selected.config, frozen.model));
  const results = predictions.map(prediction => decide(prediction, frozen.selected.threshold));
  const summary = summarizeSplit(data.doc, resultMapFromRows(rows, results), { bootstrap: 1000, bootstrapSeed: 'structured-ce-independent-bootstrap-v1' });
  const { by_group: _byGroup, ...aggregate } = summary;
  const output = {
    format: 'shared-memory-answerability-structured-ce-independent-result-v1',
    split,
    dataset_sha256: data.rawSha,
    vector_file_sha256: data.vectorSha,
    frozen_sha256: await hashFile('./frozen.json'),
    pairs_scored: pairs,
    config: frozen.selected.config,
    threshold: frozen.selected.threshold,
    point: measure(rows, results, data.factById),
    paired: pairedReport(rows, results),
    metrics: aggregate,
    frozen_applied_once_without_refit_or_sweep: true,
    promoted: false,
  };
  if (values.output) {
    await writeFile(pathToFileURL(resolve(process.cwd(), values.output)), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(output, null, 2));
}

async function regressions() {
  if (!values['model-dir']) throw new Error('--model-dir is required');
  if (!(await exists('./frozen.json'))) throw new Error('Frozen artifact missing');
  const frozen = await readJson('./frozen.json');
  for (const [file, digest] of Object.entries(frozen.pins)) {
    if (await hashFile(file) !== digest) throw new Error(`Frozen pin mismatch: ${file}`);
  }
  const data = await loadSplit(loc(REG_DATASET), loc(REG_VECTORS));
  const enginePolicyDoc = await readJson(POLICY);
  const policy = normalizeAnswerabilityPolicy(enginePolicyDoc.policy);
  const ce = await createCrossEncoder({ modelDir: values['model-dir'], manifestPath: fileURLToPath(loc(MODEL_MANIFEST)) });
  const { rows, pairs } = await retrieve(data, ce, policy);
  const predictions = rows.map(row => predict(row, frozen.selected.config, frozen.model));
  const results = predictions.map(prediction => decide(prediction, frozen.selected.threshold));
  const summary = summarizeSplit(data.doc, resultMapFromRows(rows, results), { bootstrap: 1000, bootstrapSeed: 'structured-ce-regression-bootstrap-v1' });
  const { by_group: _byGroup, ...aggregate } = summary;
  const output = {
    format: 'shared-memory-answerability-structured-ce-regression-result-v1',
    split: data.doc.manifest.split,
    dataset_sha256: data.rawSha,
    vector_file_sha256: data.vectorSha,
    frozen_sha256: await hashFile('./frozen.json'),
    pairs_scored: pairs,
    config: frozen.selected.config,
    threshold: frozen.selected.threshold,
    point: measure(rows, results, data.factById),
    paired: pairedReport(rows, results),
    metrics: aggregate,
    promoted: false,
  };
  if (values.output) {
    await writeFile(pathToFileURL(resolve(process.cwd(), values.output)), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(output, null, 2));
}

if (values.stage === 'development') await development();
else if (values.stage === 'independent') await independent();
else await regressions();

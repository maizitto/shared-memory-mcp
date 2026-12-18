/** Offline, development-only selection, then one exploratory validation. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createCrossEncoder } from '../adapters/cross-encoder.mjs';
import { validateDataset } from '../validate.mjs';
import { sha256Hex, payloadSha256 } from '../lib.mjs';
import { classifyLeak, summarizeSplit } from '../metrics.mjs';
import { buildBenchmarkEnv, COLLECTION, MINILM_MIN_SIMILARITY, OWNER, RESULT_LIMIT } from '../harness.mjs';
import { searchFacts } from '../../../src/memory/indexer.mjs';
import { writer } from '../../../test/memory/testkit.mjs';
import { normalizeAnswerabilityPolicy } from '../../retrieval/experiments/answerability-engine.mjs';
import { extractSignals } from './features.mjs';
import { configs, fit, predict, decide, groupFolds, metric, measure, sweep, landmarks, pareto,
  RECALL_TARGET, ABSTENTION_TARGET } from './selection.mjs';

const loc = file => new URL(file, import.meta.url);
const read = async file => JSON.parse(await readFile(loc(file), 'utf8'));
const hash = async file => sha256Hex(await readFile(loc(file)));
const writeOnce = (file, data) => writeFile(loc(file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const exists = async file => stat(loc(file)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const DEV = './development-frontier.json';
const FROZEN = './frozen.json';
const STARTED = './validation-started.json';
const VALIDATED = './validation-result.json';
const FORMAT = 'shared-memory-answerability-soft-ce-v1';
const MANIFEST = '../cross-encoder-mmarco-mMiniLMv2.json';
const POLICY = '../../retrieval/experiments/answerability-engine.json';
const ENGINE = '../../retrieval/experiments/answerability-engine.mjs';
const PINNED = [
  './run.mjs', './selection.mjs', './features.mjs', MANIFEST, '../freeze.json',
  '../vectors/development.minilm.json', '../dataset/development.json',
  '../metrics.mjs', '../validate.mjs', '../constants.mjs', '../lib.mjs', '../harness.mjs',
  '../adapters/cross-encoder.mjs', '../adapters/cross-encoder-helper.py', POLICY, ENGINE,
];

const { values } = parseArgs({ options: { stage: { type: 'string' }, 'model-dir': { type: 'string' } } });
if (!['development', 'validation'].includes(values.stage) || !values['model-dir']) {
  throw new Error('Use --stage development|validation --model-dir <already-local dir>');
}
if (await exists(STARTED) || await exists(VALIDATED)) throw new Error('Exploratory validation was already attempted; no reruns or reselection');
if (values.stage === 'development' && (await exists(DEV) || await exists(FROZEN))) throw new Error('Development artifacts already exist');
const pins = Object.fromEntries(await Promise.all(PINNED.map(async path => [path, await hash(path)])));
const freeze = await read('../freeze.json');
const engine = await read(POLICY);
if (freeze.blind_commitment_sha256 !== null || freeze.engine_policy_frozen_sha256 !== pins[POLICY]
  || engine.implementation_sha256 !== pins[ENGINE]) throw new Error('Unexpected benchmark freeze or Engine hash');
const policy = normalizeAnswerabilityPolicy(engine.policy);

async function loadSplit(split) {
  const file = `../dataset/${split}.json`;
  const bytes = await readFile(loc(file));
  const rawSha = sha256Hex(bytes);
  const doc = JSON.parse(bytes.toString('utf8'));
  if (rawSha !== freeze.files[split].sha256 || payloadSha256(doc) !== freeze.files[split].dataset_sha256) {
    throw new Error(`Dataset freeze mismatch: ${split}`);
  }
  // The original benchmark already checked contamination. Do not reopen
  // historical retrieval holdouts or any other split for this follow-up.
  const checked = validateDataset(doc, { split });
  if (!checked.ok) throw new Error(`Invalid ${split}: ${checked.errors.map(e => e.code).join(', ')}`);
  const vectorBytes = await readFile(loc(`../vectors/${split}.minilm.json`));
  const fixture = JSON.parse(vectorBytes.toString('utf8'));
  if (fixture.corpus_sha256 !== rawSha) throw new Error(`Vector fixture dataset mismatch: ${split}`);
  return { doc, fixture, rawSha, vectorSha: sha256Hex(vectorBytes), factById: new Map(doc.facts.map(f => [f.id, f])) };
}

async function retrieve({ doc, fixture }, ce) {
  const env = await buildBenchmarkEnv(doc, fixture);
  const rows = [], pairs = [];
  try {
    for (const gold of doc.queries) {
      const { candidates } = await searchFacts(env.db, writer(OWNER),
        { collection: COLLECTION, query: gold.query, mode: 'hybrid', limit: RESULT_LIMIT },
        { embedding: env.search.embedding, vectors: env.search.vectors, exactLookup: true,
          lexicalIndex: true, minSimilarity: MINILM_MIN_SIMILARITY });
      rows.push({ gold, candidates, start: pairs.length });
      for (const candidate of candidates) pairs.push({ query: gold.query, passage: candidate.content });
    }
  } finally { env.db.close(); }
  const batch = await ce.scoreBatch(pairs);
  if (batch.scores.length !== pairs.length || !batch.scores.every(Number.isFinite)) throw new Error('Incomplete CE scoring');
  for (const row of rows) {
    row.scores = batch.scores.slice(row.start, row.start + row.candidates.length);
    row.signal = extractSignals(row.gold.query, row.candidates, row.scores, policy);
  }
  return { rows, pairs: pairs.length };
}

function fittedModels(train) {
  const models = new Map();
  return config => {
    const key = `${config.family}/${config.ridge}`;
    if (!models.has(key)) models.set(key, fit(train, config));
    return models.get(key);
  };
}

function foldsOOF(rows, factById, k, salt) {
  const folds = groupFolds(rows, k, salt);
  const inFoldOrder = folds.flat();
  const out = configs.map(() => []);
  for (const [held, test] of folds.entries()) {
    const model = fittedModels(folds.filter((_, i) => held !== i).flat());
    for (const [i, config] of configs.entries()) out[i].push(...test.map(row => predict(row, config, model(config))));
  }
  return configs.map((config, i) => {
    const points = sweep(inFoldOrder, out[i], factById).map(p => ({ config, ...p }));
    return { config, points: pareto(points), ...landmarks(points) };
  });
}

function select(families) {
  const points = families.flatMap(f => f.points);
  const best = landmarks(points);
  return { ...best, selected: best.highRecall ?? best.maxRecall };
}

function diagnostic(summary) {
  const { by_group, ...withoutGroups } = summary;
  return withoutGroups;
}

const ce = await createCrossEncoder({ modelDir: values['model-dir'], manifestPath: fileURLToPath(loc(MANIFEST)) });
if (values.stage === 'development') {
  const data = await loadSplit('development');
  const { rows, pairs } = await retrieve(data, ce);
  const { factById } = data;
  const families = foldsOOF(rows, factById, 5, 'soft-ce-final-v1');
  // Fixed CE is a diagnostic reference, not eligible to replace the soft
  // candidate frozen for the one exploratory validation.
  const learned = families.filter(f => f.config.family !== 'ce');
  const { selected } = select(learned);
  if (!selected) throw new Error('No safe development operating point');
  const frontier = select(families);
  const folds = groupFolds(rows, 5, 'soft-ce-final-v1');
  const outerResults = [], outer = [];
  for (const [held, test] of folds.entries()) {
    const train = folds.filter((_, i) => held !== i).flat();
    const inner = foldsOOF(train, factById, 4, `soft-ce-inner-v1:${held}`);
    const { selected: pick } = select(inner.filter(f => f.config.family !== 'ce'));
    const model = fit(train, pick.config);
    const predictions = test.map(row => predict(row, pick.config, model));
    outerResults.push(...predictions.map(p => decide(p, pick.threshold)));
    outer.push({ held, groups: new Set(test.map(r => r.gold.group_id)).size, chosen: pick,
      held_out: metric(test, predictions, pick.threshold, factById) });
  }
  const model = fit(rows, selected.config);
  const refit = rows.map(row => predict(row, selected.config, model));
  const upperBound = rows.filter(r => r.gold.expected_status === 'supported').reduce((total, row) => {
    const required = row.gold.required_fact_ids;
    return total + Math.min(3, row.candidates.filter(c => required.includes(c.id)).length) / required.length;
  }, 0) / selected.answerable;
  const report = {
    format: FORMAT, split: 'development', validation_opened: false, pairs,
    recall_target_strict_gt: RECALL_TARGET, abstention_target_strict_gt: ABSTENTION_TARGET,
    retrieval_pool_upper_bound_recall_at_3: upperBound,
    retrieved_candidates_with_leak: rows.reduce((total, row) =>
      total + row.candidates.filter(c => classifyLeak(c, row.gold, factById)).length, 0),
    pooled_group_oof: { configurations: families.length, ...frontier,
      frontier: pareto(families.flatMap(f => f.points)), per_configuration: families },
    nested_group_oof: { folds: outer, pooled: measure(folds.flat(), outerResults, factById) },
    refit_same_threshold_in_sample: metric(rows, refit, selected.threshold, factById),
  };
  await writeOnce(DEV, report);
  const frozen = { format: FORMAT, status: 'frozen_before_validation', frozen_at: new Date().toISOString(),
    pins, development_frontier_sha256: await hash(DEV), selected, model };
  await writeOnce(FROZEN, frozen);
  console.log(JSON.stringify({ selected, highRecall: frontier.highRecall, highAbstention: frontier.highAbstention,
    nested: report.nested_group_oof.pooled, frozen_sha256: await hash(FROZEN) }, null, 2));
} else {
  const frozen = await read(FROZEN);
  if (frozen.format !== FORMAT || frozen.status !== 'frozen_before_validation'
    || frozen.development_frontier_sha256 !== await hash(DEV)
    || JSON.stringify(frozen.pins) !== JSON.stringify(pins)) throw new Error('Frozen selection or inputs mismatch');
  const { config, threshold } = frozen.selected;
  const frozenSha = await hash(FROZEN);
  await writeOnce(STARTED, { format: FORMAT, frozen_sha256: frozenSha, started_at: new Date().toISOString() });
  // Once this marker exists, no reruns, even on failure. Only this branch
  // opens validation, and it has no fit/threshold sweep or reselection.
  const data = await loadSplit('validation');
  const { rows, pairs } = await retrieve(data, ce);
  const results = rows.map(row => decide(predict(row, config, frozen.model), threshold));
  const point = measure(rows, results, data.factById);
  const summary = summarizeSplit(data.doc, new Map(rows.map((row, i) => [row.gold.id, results[i]])));
  const result = {
    format: FORMAT, status: 'exploratory_non_independent', validation_attempts: 1,
    frozen_sha256: frozenSha, dataset_sha256: data.rawSha, vector_file_sha256: data.vectorSha, pairs,
    config, threshold, point, joint_gate_passed: point.recall > RECALL_TARGET && point.abstention > ABSTENTION_TARGET && point.leaks === 0,
    metrics: diagnostic(summary), blind_used: false, promoted: false,
  };
  await writeOnce(VALIDATED, result);
  console.log(JSON.stringify({ point, joint_gate_passed: result.joint_gate_passed }, null, 2));
}

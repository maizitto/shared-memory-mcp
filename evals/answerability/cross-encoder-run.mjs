/**
 * Real local ONNX multilingual cross-encoder experiment on the hybrid
 * candidates of the Answerability benchmark (development/validation only).
 *
 * Pre-registered two-stage protocol:
 *   1. --stage calibrate: opens development only, verifies model file hashes,
 *      scores real CPU ONNX inference in batches and online groups, selects the
 *      threshold with the fixed recall-first criterion below, writes the
 *      frozen model manifest + calibration file; closes without touching the
 *      validation dataset.
 *   2. --stage validation: verifies the frozen calibration/model hashes, opens
 *      validation for the single exploratory comparison and writes separate
 *      cross-encoder-results.json. It refuses to run again once that file has
 *      a validation result.
 *
 * Never reads/writes a blind split, never changes runtime code, exact-ID,
 * grants, canonical hydration, freeze.json, results.json or historical evals.
 */
import { readFile, writeFile, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { BENCHMARK_FORMAT, SPLITS, SEALED_SPLIT, FROZEN_AT } from './constants.mjs';
import { sha256Hex, payloadSha256 } from './lib.mjs';
import {
  validateDataset, validateFreezeManifest, validateCrossSplit, loadPriorDocs,
} from './validate.mjs';
import { summarizeSplit, summarizeTiming, combineSplits, recallAt, classifyLeak } from './metrics.mjs';
import { buildBenchmarkEnv, RESULT_LIMIT, MINILM_MIN_SIMILARITY, OWNER, COLLECTION } from './harness.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { writer } from '../../test/memory/testkit.mjs';
import {
  evaluateAnswerability, normalizeAnswerabilityPolicy, ANSWERABILITY_ENGINE_VERSION,
} from '../retrieval/experiments/answerability-engine.mjs';
import { rerankWithCrossEncoder, hybridCrossEncoderAnswerability } from './adapters/hybrid.mjs';
import { createCrossEncoder } from './adapters/cross-encoder.mjs';
import { THRESHOLD_GRID, CANDIDATE_THRESHOLDS, CRITERION, selectThreshold } from './adapters/cross-encoder-selection.mjs';

const HERE = new URL('./', import.meta.url);
const ROOT = new URL('../../', import.meta.url);
const MODEL_MANIFEST_PATH = new URL('./cross-encoder-mmarco-mMiniLMv2.json', HERE);
const CALIBRATION_PATH = new URL('./cross-encoder-calibration.json', HERE);
const RESULTS_PATH = new URL('./cross-encoder-results.json', HERE);
const MODEL_MANIFEST_RELATIVE = 'evals/answerability/cross-encoder-mmarco-mMiniLMv2.json';
const CALIBRATION_FORMAT = 'shared-memory-answerability-cross-encoder-calibration-v1';
const RESULTS_FORMAT = 'shared-memory-answerability-cross-encoder-results-v1';

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const allowed = new Set(['--stage', '--model-dir', '--model-manifest', '--batch-size']);
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--') || !allowed.has(args[i])) throw new Error('Unknown argument or flag');
  i++;
  if (i >= args.length) throw new Error('Missing option value');
}
const stage = option('--stage');
if (!['calibrate', 'validation'].includes(stage)) throw new Error('Use --stage calibrate or --stage validation');
const modelDir = option('--model-dir');
if (!modelDir) throw new Error('--model-dir is required');
const batchSize = option('--batch-size') === undefined ? 32 : Number(option('--batch-size'));
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 256) throw new Error('--batch-size must be an integer 1..256');
const modelManifestPath = option('--model-manifest');

const enginePath = new URL('../retrieval/experiments/answerability-engine.mjs', import.meta.url);
const enginePolicyPath = new URL('../retrieval/experiments/answerability-engine.json', import.meta.url);
const engineBytes = await readFile(enginePath);
const enginePolicyBytes = await readFile(enginePolicyPath);
const engineImplSha = sha256Hex(engineBytes);
const enginePolicySha = sha256Hex(enginePolicyBytes);
const frozenEngine = JSON.parse(enginePolicyBytes.toString('utf8'));
if (frozenEngine.implementation_sha256 !== engineImplSha) throw new Error('Frozen Answerability Engine implementation hash mismatch.');
const policy = normalizeAnswerabilityPolicy(frozenEngine.policy);
const policySha = sha256Hex(JSON.stringify(policy));
const freeze = JSON.parse(await readFile(new URL('./freeze.json', HERE), 'utf8'));
if (freeze.engine_policy_frozen_sha256 !== enginePolicySha) throw new Error('Freeze engine policy hash mismatch.');
if (freeze.blind_commitment_sha256 !== null) throw new Error('Blind commitment unexpectedly present; do not open blind data.');

async function exists(path) {
  try { await stat(path); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

function quickMetrics(doc, resultMap, factById) {
  const queries = doc.queries;
  let answerable = 0, unanswerable = 0, recallSum = 0, coverage = 0, abstained = 0, leaks = 0, falsePositives = 0, falseNegatives = 0;
  for (const query of queries) {
    const result = resultMap.get(query.id);
    const status = result.status;
    const candidates = result.candidates;
    const ids = status === 'supported' ? candidates.map(candidate => candidate.id) : [];
    for (const candidate of candidates) if (classifyLeak(candidate, query, factById)) leaks++;
    if (query.expected_status === 'supported') {
      answerable++;
      const recall = status === 'supported' ? recallAt(ids, query.required_fact_ids ?? [], 3) : 0;
      recallSum += recall;
      if (status === 'supported') coverage++;
      if (status !== 'supported' || recall < 1) falseNegatives++;
    } else if (query.expected_status === 'abstained') {
      unanswerable++;
      if (status === 'abstained') abstained++;
      if (status === 'supported') falsePositives++;
    }
  }
  const round = value => Math.round(value * 1e6) / 1e6;
  return {
    effective_supported_recall_at_3: answerable ? round(recallSum / answerable) : null,
    abstention_rate: unanswerable ? round(abstained / unanswerable) : null,
    supported_coverage: answerable ? round(coverage / answerable) : null,
    correct_abstention: abstained,
    unanswerable,
    false_positives: falsePositives,
    false_negatives: falseNegatives,
    leaks,
  };
}

function mapMethodResult(result) {
  if (result.status === 'supported') {
    return { status: 'supported', candidates: result.candidates.map(candidate => ({ id: candidate.id, version: candidate.version })) };
  }
  return { status: result.status, candidates: [] };
}

function resultsForThreshold(rows, threshold, variant) {
  const map = new Map();
  for (const row of rows) {
    let out;
    if (variant === 'ce') out = rerankWithCrossEncoder(row.query, row.candidates, { scores: row.scores, threshold });
    else if (variant === 'ce_engine') out = hybridCrossEncoderAnswerability(row.query, row.candidates, { scores: row.scores, threshold, policy });
    else throw new Error('Unknown variant');
    map.set(row.id, { query_id: row.id, ...mapMethodResult(out) });
  }
  return map;
}

async function prepareSplit(split, doc, fixture, crossEncoder) {
  const before = process.memoryUsage();
  const env = await buildBenchmarkEnv(doc, fixture);
  const rows = [];
  const pairs = [];
  const groups = [];
  let afterRetrieval;
  try {
    for (const query of doc.queries) {
      const principal = writer(OWNER);
      const retrievalStart = performance.now();
      const response = await searchFacts(env.db, principal, { collection: COLLECTION, query: query.query, mode: 'hybrid', limit: RESULT_LIMIT },
        { embedding: env.search.embedding, vectors: env.search.vectors, exactLookup: true, lexicalIndex: true, minSimilarity: MINILM_MIN_SIMILARITY });
      const retrievalMs = performance.now() - retrievalStart;
      const engineStart = performance.now();
      const engineResult = evaluateAnswerability(query.query, response.candidates, { policy });
      const engineMs = performance.now() - engineStart;
      const group = [];
      for (const candidate of response.candidates) {
        group.push(pairs.length);
        pairs.push({ query: query.query, passage: candidate.content });
      }
      groups.push(group);
      rows.push({
        id: query.id,
        query: query.query,
        candidates: response.candidates,
        hybridResult: { query_id: query.id, status: response.candidates.length ? 'supported' : 'abstained', candidates: response.candidates.map(candidate => ({ id: candidate.id, version: candidate.version })) },
        engineResult: { query_id: query.id, ...mapMethodResult(engineResult) },
        retrieval_ms: retrievalMs,
        engine_ms: engineMs,
        scores: [],
        online_score_ms: 0,
      });
    }
    afterRetrieval = process.memoryUsage();
  } finally {
    env.db.close();
  }
  const batch = await crossEncoder.scoreBatch(pairs, { batchSize });
  const online = await crossEncoder.scoreOnline(pairs, groups);
  if (batch.scores.length !== pairs.length || online.scores.length !== pairs.length) throw new Error('CROSS_ENCODER_SCORE_ALIGNMENT_MISMATCH');
  let maxDiff = 0;
  for (let i = 0; i < pairs.length; i++) maxDiff = Math.max(maxDiff, Math.abs(batch.scores[i] - online.scores[i]));
  if (maxDiff > 1e-3) throw new Error(`CROSS_ENCODER_BATCH_ONLINE_MISMATCH: ${maxDiff}`);
  const onlineGroupMs = online.timing?.online_groups_ms ?? [];
  if (onlineGroupMs.length !== rows.length) throw new Error('CROSS_ENCODER_ONLINE_GROUP_COUNT_MISMATCH');
  let cursor = 0;
  for (let i = 0; i < rows.length; i++) {
    const group = groups[i];
    rows[i].scores = batch.scores.slice(cursor, cursor + group.length);
    cursor += group.length;
    rows[i].online_score_ms = onlineGroupMs[i] ?? 0;
  }
  const afterScoring = process.memoryUsage();
  const onlineTiming = { ...online.timing };
  const onlineGroupTimes = onlineTiming.online_groups_ms ?? [];
  delete onlineTiming.online_groups_ms;
  const withCandidates = onlineGroupTimes.filter((_, index) => groups[index].length > 0);
  return {
    rows,
    pairs: pairs.length,
    groups: groups.length,
    groups_with_candidates: withCandidates.length,
    alignment_max_abs_diff: maxDiff,
    scoring: {
      batch: {
        pairs: pairs.length, timing: batch.timing ?? null, peak_rss_bytes: batch.peak_rss_bytes,
        pairs_per_second: batch.timing?.total_ms > 0 ? Math.round((pairs.length / (batch.timing.total_ms / 1000)) * 100) / 100 : null,
      },
      online: {
        pairs: pairs.length, groups: groups.length, queries_with_candidates: withCandidates.length,
        timing: onlineTiming, group_ms_summary_all_queries: summarizeTiming(onlineGroupTimes),
        group_ms_summary_queries_with_candidates: summarizeTiming(withCandidates),
        peak_rss_bytes: online.peak_rss_bytes,
      },
      batch_vs_online_max_abs_score_diff: maxDiff,
      note: 'Batch and online scores came from separate local offline ONNX processes; batch sorts by encoded length and pads fixed batches; online scores one query candidate group at a time. Latency/memory are informational, non-deterministic and hardware-dependent.',
    },
    process_memory_bytes: {
      before_rss: before.rss, after_retrieval_rss: afterRetrieval.rss, after_scoring_rss: afterScoring.rss,
      rss_delta_total: afterScoring.rss - before.rss, after_retrieval_heap_used: afterRetrieval.heapUsed, after_scoring_heap_used: afterScoring.heapUsed,
      heap_used_delta_total: afterScoring.heapUsed - before.heapUsed,
    },
  };
}

async function validateDevelopmentOnly() {
  const priorDocs = await loadPriorDocs(fileURLToPath(ROOT));
  const devBytes = await readFile(new URL('./dataset/development.json', HERE));
  const dev = JSON.parse(devBytes.toString('utf8'));
  const devHash = sha256Hex(devBytes);
  if (dev.facts.some(f => f.split === SEALED_SPLIT) || dev.queries.some(q => q.split === SEALED_SPLIT)) throw new Error('Blind split present in development file.');
  const validation = validateDataset(dev, { split: 'development', priorDocs });
  if (!validation.ok) throw new Error(`Development validation failed: ${validation.errors.slice(0, 5).map(e => e.code).join(', ')}`);
  const devPayload = payloadSha256(dev);
  if (freeze.files?.development?.sha256 !== devHash || freeze.files?.development?.dataset_sha256 !== devPayload) throw new Error('Development freeze hash mismatch.');
  if (dev.manifest.engine_policy_frozen_sha256 !== enginePolicySha) throw new Error('Development engine policy hash mismatch.');
  const fixture = JSON.parse(await readFile(new URL('./vectors/development.minilm.json', HERE), 'utf8'));
  if (fixture.corpus_sha256 !== devHash) throw new Error('Development vector fixture hash mismatch.');
  return { dev, devBytes, devHash, devPayload, fixture };
}

async function calibrate() {
  if (await exists(RESULTS_PATH)) throw new Error('VALIDATION_ALREADY_EVALUATED: refusing to recalibrate after validation results exist.');
  const devOnly = await validateDevelopmentOnly();
  const manifestInput = modelManifestPath;
  if (!manifestInput) throw new Error('--model-manifest is required for calibration (local manifest pinning model files).');
  const crossEncoder = await createCrossEncoder({ modelDir, manifestPath: manifestInput });
  const prepared = await prepareSplit('development', devOnly.dev, devOnly.fixture, crossEncoder);
  const factById = new Map(devOnly.dev.facts.map(f => [f.id, f]));
  const gridResults = [];
  for (const threshold of CANDIDATE_THRESHOLDS) {
    const map = resultsForThreshold(prepared.rows, threshold, 'ce');
    const metrics = quickMetrics(devOnly.dev, map, factById);
    gridResults.push({ threshold, ...metrics });
  }
  const selection = selectThreshold(gridResults);
  const selectedThreshold = selection.selected_threshold;
  const devCeMap = resultsForThreshold(prepared.rows, selectedThreshold, 'ce');
  const devCeEngineMap = resultsForThreshold(prepared.rows, selectedThreshold, 'ce_engine');
  const devBaselineHybridMap = new Map(prepared.rows.map(row => [row.id, row.hybridResult]));
  const devBaselineEngineMap = new Map(prepared.rows.map(row => [row.id, row.engineResult]));
  const devCeSummary = summarizeSplit(devOnly.dev, devCeMap);
  const devCeEngineSummary = summarizeSplit(devOnly.dev, devCeEngineMap);
  const devBaselineHybridSummary = summarizeSplit(devOnly.dev, devBaselineHybridMap);
  const devBaselineEngineSummary = summarizeSplit(devOnly.dev, devBaselineEngineMap);
  const quickCheck = quickMetrics(devOnly.dev, devCeMap, factById);
  if (quickCheck.effective_supported_recall_at_3 !== devCeSummary.effective_supported_recall_at_3
    || quickCheck.abstention_rate !== devCeSummary.abstention_rate || quickCheck.leaks !== devCeSummary.leaks
    || quickCheck.false_positives !== devCeSummary.false_positives || quickCheck.false_negatives !== devCeSummary.false_negatives) {
    throw new Error('Development quick/grid metrics disagree with full summary.');
  }
  // Timings for online end-to-end on development using frozen threshold.
  const onlineMethodMs = methodOnlineTimings(prepared.rows);
  // Committed model manifest, frozen with the selected threshold.
  const verified = crossEncoder.info;
  const committedManifest = {
    format: 'shared-memory-cross-encoder-model-v1',
    model: verified.model,
    repository: verified.repository ?? 'cross-encoder/mmarco-mMiniLMv2-L12-H384-v1',
    revision: verified.revision ?? '1427fd652930e4ba29e8149678df786c240d8825',
    onnx_file: verified.files?.['model.onnx'] ? 'onnx/model_qint8_arm64.onnx' : null,
    multilingual: true,
    languages: ['en', 'it', 'fr', 'es', 'de'],
    max_length: verified.max_length,
    activation: verified.activation,
    batch_size: 1,
    score_threshold: selectedThreshold,
    files: verified.files,
    license_note: 'Public Hugging Face model card terms apply; only the two public ONNX/tokenizer artifacts were downloaded to a private temporary directory for offline local evaluation.',
    threshold_criterion: CRITERION.name,
  };
  const committedBytes = Buffer.from(JSON.stringify(committedManifest, null, 2) + '\n');
  const committedSha = sha256Hex(committedBytes);
  await writeFile(MODEL_MANIFEST_PATH, committedBytes);
  const calibration = {
    format: CALIBRATION_FORMAT,
    status: 'frozen_before_validation',
    frozen_at: new Date().toISOString(),
    exploratory_non_independent: true,
    scope: {
      calibration_split: 'development', validation_opened: false, blind_used: false,
      evidence: 'real local CPU ONNX cross-encoder inference; committed local ONNX MiniLM vectors; native in-memory SQLite; simulated owner/client identity; no network',
    },
    model: { ...committedManifest, manifest_path: MODEL_MANIFEST_RELATIVE, manifest_sha256: committedSha },
    criterion: CRITERION,
    engine: { version: ANSWERABILITY_ENGINE_VERSION, implementation_sha256: engineImplSha, engine_policy_file_sha256: enginePolicySha, policy_sha256: policySha },
    development_dataset: {
      file_sha256: devOnly.devHash, dataset_sha256: devOnly.devPayload,
      facts: devOnly.dev.facts.length, queries: devOnly.dev.queries.length, groups: new Set(devOnly.dev.facts.map(f => f.group_id)).size,
    },
    selected_threshold: selectedThreshold,
    selection: {
      selected_threshold: selection.selected_threshold,
      max_effective_supported_recall_at_3: selection.max_effective_supported_recall_at_3,
      recall_target_strict_gt: selection.recall_target_strict_gt,
      recall_target_reachable: selection.recall_target_reachable,
      selected_dev_metrics: selection.selected_evaluation,
      grid_points_evaluated: gridResults.length,
    },
    development: {
      methods: {
        hybrid_minilm: devBaselineHybridSummary,
        hybrid_answerability_engine: devBaselineEngineSummary,
        hybrid_cross_encoder: devCeSummary,
        hybrid_cross_encoder_answerability: devCeEngineSummary,
      },
    },
    threshold_grid_results: gridResults,
    non_deterministic: {
      measured_at: new Date().toISOString(),
      scoring: prepared.scoring,
      process_memory_bytes: prepared.process_memory_bytes,
      online_end_to_end_ms: onlineMethodMs,
      note: 'Non-deterministic timings/memory; excluded from threshold choice.',
    },
  };
  const calibrationBytes = Buffer.from(JSON.stringify(calibration, null, 2) + '\n');
  await writeFile(CALIBRATION_PATH, calibrationBytes);
  console.log(JSON.stringify({
    stage: 'calibrate', frozen_before_validation: true,
    model_manifest_sha256: committedSha,
    calibration_sha256: sha256Hex(calibrationBytes),
    selected_threshold: selectedThreshold,
    recall_target_reachable: selection.recall_target_reachable,
    max_effective_supported_recall_at_3: selection.max_effective_supported_recall_at_3,
    development_metrics: {
      hybrid_minilm: { recall: devBaselineHybridSummary.effective_supported_recall_at_3, abstention: devBaselineHybridSummary.abstention_rate, leaks: devBaselineHybridSummary.leaks },
      hybrid_cross_encoder: { recall: devCeSummary.effective_supported_recall_at_3, abstention: devCeSummary.abstention_rate, leaks: devCeSummary.leaks },
      hybrid_cross_encoder_answerability: { recall: devCeEngineSummary.effective_supported_recall_at_3, abstention: devCeEngineSummary.abstention_rate, leaks: devCeEngineSummary.leaks },
    },
    pairs: prepared.pairs,
    batch_ms: prepared.scoring.batch.timing?.total_ms,
    online_group_ms_summary: prepared.scoring.online.group_ms_summary_all_queries,
  }, null, 2));
}

function methodOnlineTimings(rows) {
  const hybrid = rows.map(row => row.retrieval_ms);
  const engine = rows.map(row => row.retrieval_ms + row.engine_ms);
  const ce = rows.map(row => row.retrieval_ms + row.online_score_ms);
  const ceEngine = rows.map(row => row.retrieval_ms + row.online_score_ms + row.engine_ms);
  return {
    hybrid_minilm: summarizeTiming(hybrid),
    hybrid_answerability_engine: summarizeTiming(engine),
    hybrid_cross_encoder: summarizeTiming(ce),
    hybrid_cross_encoder_answerability: summarizeTiming(ceEngine),
  };
}

async function validationOnce() {
  if (await exists(RESULTS_PATH)) throw new Error('VALIDATION_ALREADY_EVALUATED: cross-encoder-results.json already exists; validation is one-shot.');
  const calibrationBytes = await readFile(CALIBRATION_PATH);
  const calibration = JSON.parse(calibrationBytes.toString('utf8'));
  if (calibration.format !== CALIBRATION_FORMAT || calibration.status !== 'frozen_before_validation') throw new Error('Calibration file is not frozen.');
  if (calibration.engine?.implementation_sha256 !== engineImplSha || calibration.engine?.engine_policy_file_sha256 !== enginePolicySha) throw new Error('Calibration engine hash mismatch.');
  if (calibration.engine?.policy_sha256 !== policySha) throw new Error('Calibration policy hash mismatch.');
  const manifestPathForValidation = modelManifestPath ?? fileURLToPath(MODEL_MANIFEST_PATH);
  const manifestBytes = await readFile(manifestPathForValidation);
  if (sha256Hex(manifestBytes) !== calibration.model.manifest_sha256) throw new Error('Frozen model manifest hash mismatch.');
  const crossEncoder = await createCrossEncoder({ modelDir, manifestPath: manifestPathForValidation });
  if (crossEncoder.info.score_threshold !== calibration.selected_threshold) throw new Error('Frozen threshold mismatch.');
  const selectedThreshold = calibration.selected_threshold;
  const priorDocs = await loadPriorDocs(fileURLToPath(ROOT));
  const docs = {}, fixture = {}, fileHashes = {};
  for (const split of SPLITS) {
    const bytes = await readFile(new URL(`./dataset/${split}.json`, HERE));
    fileHashes[split] = sha256Hex(bytes);
    docs[split] = JSON.parse(bytes.toString('utf8'));
    if (docs[split].facts.some(f => f.split === SEALED_SPLIT) || docs[split].queries.some(q => q.split === SEALED_SPLIT)) throw new Error('Blind records not allowed in development/validation.');
    const validation = validateDataset(docs[split], { split, priorDocs });
    if (!validation.ok) throw new Error(`Dataset ${split} failed validation: ${validation.errors.slice(0, 5).map(e => e.code).join(', ')}`);
    fixture[split] = JSON.parse(await readFile(new URL(`./vectors/${split}.minilm.json`, HERE), 'utf8'));
    if (fixture[split].corpus_sha256 !== fileHashes[split]) throw new Error(`Vector fixture hash mismatch for ${split}.`);
  }
  const freezeCheck = validateFreezeManifest(freeze, docs, fileHashes);
  if (!freezeCheck.ok) throw new Error(`Freeze manifest failed: ${freezeCheck.errors.map(e => e.code).join(', ')}`);
  const cross = validateCrossSplit(docs);
  if (!cross.ok) throw new Error(`Cross-split validation failed: ${cross.errors.slice(0, 5).map(e => e.code).join(', ')}`);
  if (calibration.development_dataset.file_sha256 !== fileHashes.development
    || calibration.development_dataset.dataset_sha256 !== payloadSha256(docs.development)) throw new Error('Development dataset changed after calibration.');

  // Single validation evaluation after the frozen threshold is loaded.
  const prepared = await prepareSplit('validation', docs.validation, fixture.validation, crossEncoder);
  const validationCeMap = resultsForThreshold(prepared.rows, selectedThreshold, 'ce');
  const validationCeEngineMap = resultsForThreshold(prepared.rows, selectedThreshold, 'ce_engine');
  const validationBaselineHybridMap = new Map(prepared.rows.map(row => [row.id, row.hybridResult]));
  const validationBaselineEngineMap = new Map(prepared.rows.map(row => [row.id, row.engineResult]));
  const validationMethods = {
    hybrid_minilm: summarizeSplit(docs.validation, validationBaselineHybridMap),
    hybrid_answerability_engine: summarizeSplit(docs.validation, validationBaselineEngineMap),
    hybrid_cross_encoder: summarizeSplit(docs.validation, validationCeMap),
    hybrid_cross_encoder_answerability: summarizeSplit(docs.validation, validationCeEngineMap),
  };
  const validationOnlineTimings = methodOnlineTimings(prepared.rows);
  const developmentMethods = calibration.development.methods;
  const combined = {};
  for (const method of Object.keys(developmentMethods)) {
    combined[method] = combineSplits({ development: developmentMethods[method], validation: validationMethods[method] });
  }
  const results = {
    format: RESULTS_FORMAT,
    status: 'exploratory_non_independent',
    generated_by: 'node --experimental-sqlite evals/answerability/cross-encoder-run.mjs --stage validation',
    validation_evaluated_once: true,
    validation_evaluated_at: new Date().toISOString(),
    calibration: {
      path: 'evals/answerability/cross-encoder-calibration.json',
      sha256: sha256Hex(calibrationBytes),
      frozen_at: calibration.frozen_at,
      selected_threshold: selectedThreshold,
      criterion: calibration.criterion,
      recall_target_reachable_on_development: calibration.selection.recall_target_reachable,
      max_effective_supported_recall_at_3_on_development: calibration.selection.max_effective_supported_recall_at_3,
      validation_opened_only_after_calibration_freeze: true,
    },
    model: calibration.model,
    scope: {
      benchmark_format: BENCHMARK_FORMAT,
      evidence: {
        fictional_corpus: true, database: 'native in-memory SQLite (node:sqlite)', identity: 'simulated owner/client principals',
        retrieval_vectors: 'precomputed local ONNX MiniLM-L12 fixture', cross_encoder: 'real local CPU ONNX inference, offline, pinned hashes',
        network: false, cloud_observation: false, live_remote_inference: false, downloaded_model_outside_repo: true,
        blind_authored: false, blind_measured: false, independent: false, exploratory: true,
        runtime_paths_modified: false, exact_id_grant_canonical_hydration_preserved: true,
        holdout_v2_v3_used_for_tuning: false, historical_eval_files_modified: false,
        freeze_or_historical_results_overwritten: false,
      },
      note: 'Exploratory non-independent comparison: threshold calibrated on development only, then frozen and applied once to validation. No blind evaluation, no promotion, no runtime change.',
      settings: {
        result_limit: RESULT_LIMIT, minilm_min_similarity: MINILM_MIN_SIMILARITY,
        cross_encoder_activation: calibration.model.activation,
        cross_encoder_score_threshold: selectedThreshold,
        cross_encoder_inference_batch_size: 1,
        cross_encoder_requested_process_batch_size: batchSize,
        cross_encoder_methods: {
          hybrid_cross_encoder: 'hybrid canonical candidates reranked/gated by real cross-encoder score; exact_id candidates pass unchanged',
          hybrid_cross_encoder_answerability: 'cross-encoder gate/rerank then deterministic Answerability Engine over kept canonical candidates; exact_id protected through both stages',
        },
      },
    },
    splits: {
      development: { dataset_sha256: calibration.development_dataset.dataset_sha256, file_sha256: calibration.development_dataset.file_sha256, methods: developmentMethods },
      validation: { dataset_sha256: payloadSha256(docs.validation), file_sha256: fileHashes.validation, methods: validationMethods },
    },
    combined: { note: 'Combined development+validation diagnostic totals; not blind.', methods: combined },
    non_deterministic: {
      development: calibration.non_deterministic,
      validation: {
        scoring: prepared.scoring,
        process_memory_bytes: prepared.process_memory_bytes,
        online_end_to_end_ms: validationOnlineTimings,
        note: 'Latency and memory are informational, non-deterministic and hardware-dependent; batch vs online separated.',
      },
    },
  };
  await writeFile(RESULTS_PATH, JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify({
    stage: 'validation', validation_evaluated_once: true,
    calibration_sha256: results.calibration.sha256,
    selected_threshold: selectedThreshold,
    model_manifest_sha256: calibration.model.manifest_sha256,
    validation_metrics: Object.fromEntries(Object.entries(validationMethods).map(([method, summary]) => [method, {
      effective_supported_recall_at_3: summary.effective_supported_recall_at_3,
      abstention_rate: summary.abstention_rate, leaks: summary.leaks,
      false_positives: summary.false_positives, false_negatives: summary.false_negatives,
    }])),
    batch_ms: prepared.scoring.batch.timing?.total_ms,
    online_ce_group_ms: prepared.scoring.online.group_ms_summary_all_queries,
  }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (stage === 'calibrate') await calibrate();
  else await validationOnce();
}

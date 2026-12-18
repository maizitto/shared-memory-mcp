/**
 * Reproducible Answerability benchmark runner for the authored development and
 * validation splits. Validates freeze hashes, schema/quotas, group disjointness,
 * contamination and gold checks before measuring. It never opens or generates a
 * blind split by default; a sealed blind file requires explicit --blind with a
 * matching commitment hash. Offline: native in-memory SQLite, simulated owner
 * and client identities, committed local ONNX MiniLM vectors; no network.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  BENCHMARK_FORMAT, RESULTS_FORMAT, SPLITS, SEALED_SPLIT,
} from './constants.mjs';
import { sha256Hex, payloadSha256 } from './lib.mjs';
import {
  validateDataset, validateFreezeManifest, validateCrossSplit, loadPriorDocs,
} from './validate.mjs';
import { summarizeSplit, summarizeTiming, combineSplits } from './metrics.mjs';
import { buildBenchmarkEnv, RESULT_LIMIT, MINILM_MIN_SIMILARITY, OWNER, COLLECTION } from './harness.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { writer } from '../../test/memory/testkit.mjs';
import {
  evaluateAnswerability, normalizeAnswerabilityPolicy, ANSWERABILITY_ENGINE_VERSION,
} from '../retrieval/experiments/answerability-engine.mjs';
import { rerankWithCrossEncoder } from './adapters/hybrid.mjs';
import { createCrossEncoder } from './adapters/cross-encoder.mjs';

const HERE = new URL('./', import.meta.url);
const ROOT = new URL('../../', import.meta.url);
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const allowedFlags = new Set(['--split', '--check', '--write', '--json', '--cross-encoder-model', '--cross-encoder-manifest', '--blind', '--blind-dataset', '--blind-vectors', '--commitment']);
for (let i = 0; i < args.length; i++) {
  const token = args[i];
  if (!token.startsWith('--')) throw new Error('Unexpected argument');
  if (!allowedFlags.has(token)) throw new Error(`Unknown flag ${token}`);
  if (!['--check', '--write', '--json', '--blind'].includes(token)) { i++; if (i >= args.length) throw new Error(`Missing value for ${token}`); }
}
if (flag('--check') && flag('--write')) throw new Error('Use --check or --write, not both.');
const splitOption = option('--split') ?? 'both';
if (!['development', 'validation', 'both'].includes(splitOption)) throw new Error('--split must be development, validation or both');
const methodLabels = {
  exact_id: 'Exact ID only',
  bm25: 'BM25 only',
  semantic_minilm: 'Embeddings only (MiniLM-L12)',
  hybrid_minilm: 'Hybrid: exact + BM25 + MiniLM-L12',
  hybrid_answerability_engine: 'Hybrid + deterministic Answerability Engine',
  hybrid_cross_encoder: 'Hybrid + optional local multilingual cross-encoder',
};

const enginePath = new URL('../retrieval/experiments/answerability-engine.mjs', import.meta.url);
const enginePolicyPath = new URL('../retrieval/experiments/answerability-engine.json', import.meta.url);
const engineBytes = await readFile(enginePath);
const enginePolicyBytes = await readFile(enginePolicyPath);
const enginePolicySha = sha256Hex(enginePolicyBytes);
const engineImplSha = sha256Hex(engineBytes);
const frozenEngine = JSON.parse(enginePolicyBytes.toString('utf8'));
if (frozenEngine.implementation_sha256 !== engineImplSha) throw new Error('Frozen Answerability Engine implementation hash mismatch.');
const policy = normalizeAnswerabilityPolicy(frozenEngine.policy);
const policySha = sha256Hex(JSON.stringify(policy));

const freeze = JSON.parse(await readFile(new URL('./freeze.json', HERE), 'utf8'));
if (freeze.engine_policy_frozen_sha256 !== enginePolicySha) throw new Error('Freeze engine policy hash mismatch.');

async function loadAndValidateNonBlind() {
  const priorDocs = await loadPriorDocs(fileURLToPath(ROOT));
  const docs = {}, fixture = {}, fileHashes = {}, datasetHashes = {};
  for (const split of SPLITS) {
    const bytes = await readFile(new URL(`./dataset/${split}.json`, HERE));
    fileHashes[split] = sha256Hex(bytes);
    docs[split] = JSON.parse(bytes.toString('utf8'));
    datasetHashes[split] = payloadSha256(docs[split]);
    if (docs[split].facts.some(f => f.split === SEALED_SPLIT) || docs[split].queries.some(q => q.split === SEALED_SPLIT)) {
      throw new Error('BLIND_SPLIT_SEALED: blind records are not allowed in development/validation files.');
    }
    const validation = validateDataset(docs[split], { split, priorDocs });
    if (!validation.ok) throw new Error(`Dataset ${split} failed validation: ${validation.errors.slice(0, 5).map(e => e.code).join(', ')}`);
    fixture[split] = JSON.parse(await readFile(new URL(`./vectors/${split}.minilm.json`, HERE), 'utf8'));
    if (fixture[split].corpus_sha256 !== fileHashes[split]) throw new Error(`Vector fixture hash mismatch for ${split}.`);
  }
  const freezeCheck = validateFreezeManifest(freeze, docs, fileHashes);
  if (!freezeCheck.ok) throw new Error(`Freeze manifest failed: ${freezeCheck.errors.map(e => e.code).join(', ')}`);
  const cross = validateCrossSplit(docs);
  if (!cross.ok) throw new Error(`Cross-split validation failed: ${cross.errors.slice(0, 5).map(e => e.code).join(', ')}`);
  return { docs, fixture, fileHashes, datasetHashes };
}

function mapResult(candidates, statusOverride) {
  if (statusOverride !== undefined) {
    return { status: statusOverride, candidates: statusOverride === 'supported' ? candidates.map(c => ({ id: c.id, version: c.version })) : [] };
  }
  return {
    status: candidates.length ? 'supported' : 'abstained',
    candidates: candidates.map(c => ({ id: c.id, version: c.version })),
  };
}

async function measureSplit(split, doc, fixture, { crossEncoder }) {
  const before = process.memoryUsage();
  const env = await buildBenchmarkEnv(doc, fixture);
  const results = new Map(Object.keys(methodLabels).map(key => [key, new Map()]));
  const latencies = new Map(Object.keys(methodLabels).map(key => [key, []]));
  const hybridCandidates = new Map();
  const hybridSearchMs = new Map();
  let crossEncoderBatch = null;
  let peakRss = process.memoryUsage().rss;
  try {
    for (const query of doc.queries) {
      const principal = writer(OWNER);
      const call = async (mode, options) => {
        const start = performance.now();
        const response = await searchFacts(env.db, principal, { collection: COLLECTION, query: query.query, mode, limit: RESULT_LIMIT },
          { embedding: env.search.embedding, vectors: env.search.vectors, exactLookup: true, lexicalIndex: true, ...options });
        const elapsed = performance.now() - start;
        return { response, elapsed };
      };
      const exact = await call('exact', {});
      results.get('exact_id').set(query.id, { query_id: query.id, ...mapResult(exact.response.candidates) });
      latencies.get('exact_id').push(exact.elapsed);

      const bm25 = await call('lexical', { exactLookup: false });
      results.get('bm25').set(query.id, { query_id: query.id, ...mapResult(bm25.response.candidates) });
      latencies.get('bm25').push(bm25.elapsed);

      const semantic = await call('semantic', { exactLookup: false, minSimilarity: MINILM_MIN_SIMILARITY });
      results.get('semantic_minilm').set(query.id, { query_id: query.id, ...mapResult(semantic.response.candidates) });
      latencies.get('semantic_minilm').push(semantic.elapsed);

      const hybrid = await call('hybrid', { minSimilarity: MINILM_MIN_SIMILARITY });
      results.get('hybrid_minilm').set(query.id, { query_id: query.id, ...mapResult(hybrid.response.candidates) });
      latencies.get('hybrid_minilm').push(hybrid.elapsed);
      hybridCandidates.set(query.id, hybrid.response.candidates);
      hybridSearchMs.set(query.id, hybrid.elapsed);

      const engineStart = performance.now();
      const engine = evaluateAnswerability(query.query, hybrid.response.candidates, { policy });
      const engineElapsed = performance.now() - engineStart;
      results.get('hybrid_answerability_engine').set(query.id, {
        query_id: query.id,
        status: engine.status,
        candidates: engine.status === 'supported' ? engine.candidates.map(c => ({ id: c.id, version: c.version })) : [],
      });
      latencies.get('hybrid_answerability_engine').push(hybrid.elapsed + engineElapsed);
      if (process.memoryUsage().rss > peakRss) peakRss = process.memoryUsage().rss;
    }
    if (crossEncoder) {
      const pairs = [], locations = [];
      for (const query of doc.queries) {
        const candidates = hybridCandidates.get(query.id) ?? [];
        for (let index = 0; index < candidates.length; index++) {
          pairs.push({ query: query.query, passage: candidates[index].content });
          locations.push({ queryId: query.id, index });
        }
      }
      const scoreStart = performance.now();
      const scores = await crossEncoder.scorePairs(pairs);
      crossEncoderBatch = { pairs: pairs.length, elapsed_ms: scoreStart ? performance.now() - scoreStart : 0 };
      const byQuery = new Map();
      for (let i = 0; i < locations.length; i++) {
        const { queryId } = locations[i];
        if (!byQuery.has(queryId)) byQuery.set(queryId, []);
        byQuery.get(queryId).push(scores[i]);
      }
      for (const query of doc.queries) {
        const candidates = hybridCandidates.get(query.id) ?? [];
        const qScores = byQuery.get(query.id) ?? [];
        const reranked = rerankWithCrossEncoder(query.query, candidates, { scores: qScores, threshold: crossEncoder.info.score_threshold });
        results.get('hybrid_cross_encoder').set(query.id, {
          query_id: query.id,
          status: reranked.status,
          candidates: reranked.status === 'supported' ? reranked.candidates.map(c => ({ id: c.id, version: c.version })) : [],
        });
        const share = doc.queries.length ? crossEncoderBatch.elapsed_ms / doc.queries.length : 0;
        latencies.get('hybrid_cross_encoder').push((hybridSearchMs.get(query.id) ?? 0) + share);
      }
    }
  } finally {
    env.db.close();
  }
  const after = process.memoryUsage();
  const measuredMethods = crossEncoder ? Object.keys(methodLabels) : Object.keys(methodLabels).filter(key => key !== 'hybrid_cross_encoder');
  const summaries = {}, timing = {};
  for (const method of measuredMethods) {
    summaries[method] = summarizeSplit(doc, results.get(method));
    timing[method] = summarizeTiming(latencies.get(method));
  }
  return {
    summaries,
    resources: {
      evidence: 'native in-memory SQLite; local precomputed ONNX vectors; simulated owner/client identity; no network',
      timing_ms: timing,
      ...(crossEncoderBatch ? { cross_encoder_scoring_batch: { pairs: crossEncoderBatch.pairs, elapsed_ms: Math.round(crossEncoderBatch.elapsed_ms * 1000) / 1000 } } : {}),
      memory_bytes: {
        start_rss: before.rss, peak_rss: peakRss, end_rss: after.rss, rss_delta: after.rss - before.rss,
        heap_used_start: before.heapUsed, heap_used_end: after.heapUsed, heap_used_delta: after.heapUsed - before.heapUsed,
        external_delta: after.external - before.external,
      },
      note: 'Latency and memory are informational, non-deterministic and excluded from --check equality.',
    },
  };
}

function buildReport({ docs, fixture, fileHashes, datasetHashes }, measured) {
  const availability = {
    hybrid_cross_encoder: measured.crossEncoder
      ? { status: 'measured', model: measured.crossEncoder.info.model, revision: measured.crossEncoder.info.revision, files: measured.crossEncoder.info.files, score_threshold: measured.crossEncoder.info.score_threshold }
      : { status: 'not_run', reason: 'no verified local multilingual cross-encoder supplied; no inference simulated' },
  };
  const splits = {};
  for (const split of Object.keys(measured.bySplit)) {
    const entry = measured.bySplit[split];
    splits[split] = {
      dataset_sha256: datasetHashes[split],
      file_sha256: fileHashes[split],
      counts: {
        facts: docs[split].facts.length, queries: docs[split].queries.length,
        groups: new Set(docs[split].facts.map(f => f.group_id)).size,
      },
      methods: entry.summaries,
    };
  }
  const combined = {};
  for (const method of Object.keys(methodLabels)) {
    const parts = Object.fromEntries(Object.entries(splits).map(([split, value]) => [split, value.methods[method]]).filter(([, value]) => value));
    combined[method] = Object.keys(parts).length ? combineSplits(parts) : null;
  }
  const report = {
    format: RESULTS_FORMAT,
    generated_by: 'node --experimental-sqlite evals/answerability/run.mjs --write',
    scope: {
      benchmark_format: BENCHMARK_FORMAT,
      frozen_at: freeze.frozen_at,
      split_rule: freeze.split_rule,
      seed: freeze.seed,
      blind_authored: false,
      blind_measured: false,
      qualification_applicable: false,
      promotion_allowed: false,
      note: 'Development/validation are diagnostic only. Independent blind split authored separately is required before any qualification or promotion.',
      evidence: {
        fictional_corpus: true, database: 'native in-memory SQLite (node:sqlite)',
        identity: 'simulated owner/client principals', vectors: 'precomputed local ONNX MiniLM-L12 fixture',
        live_inference_during_run: false, network: false, cloud_observation: false,
        holdout_v2_v3_used_for_tuning: false, historical_eval_files_modified: false,
        prior_corpora_opened_only_for_contamination_gate: true,
        runtime_paths_modified: false, exact_id_grant_canonical_hydration_preserved: true,
      },
      engine: {
        version: ANSWERABILITY_ENGINE_VERSION, implementation_sha256: engineImplSha,
        engine_policy_file_sha256: enginePolicySha, policy_sha256: policySha, policy,
      },
      settings: {
        result_limit: RESULT_LIMIT, minilm_min_similarity: MINILM_MIN_SIMILARITY,
        threshold_note: 'Published v2 development-selected MiniLM threshold; fixed before this benchmark and never selected on validation.',
        methods: Object.fromEntries(Object.entries(methodLabels).map(([key, label]) => [key, { label, availability: availability[key] ?? { status: 'measured' } }])),
      },
    },
    splits,
    combined: { note: 'Combined development+validation diagnostic totals; not a blind result.', methods: combined },
    cross_encoder_adapter: availability.hybrid_cross_encoder,
    non_deterministic: {
      measured_at: new Date().toISOString(),
      resources: Object.fromEntries(Object.entries(measured.bySplit).map(([split, entry]) => [split, entry.resources])),
    },
  };
  return report;
}

function stripVolatile(report) {
  const clone = JSON.parse(JSON.stringify(report));
  delete clone.non_deterministic;
  return clone;
}

async function runBlind() {
  if (!flag('--blind')) throw new Error('BLIND_SPLIT_SEALED');
  const path = option('--blind-dataset');
  const commitment = option('--commitment');
  if (!path || !/^[0-9a-f]{64}$/.test(commitment ?? '')) throw new Error('BLIND_COMMITMENT_REQUIRED');
  const bytes = await readFile(path);
  const doc = JSON.parse(bytes.toString('utf8'));
  if (payloadSha256(doc) !== commitment) throw new Error('BLIND_COMMITMENT_MISMATCH');
  if (doc.manifest?.blind_commitment_sha256 !== commitment) throw new Error('BLIND_COMMITMENT_MISMATCH');
  const priorDocs = await loadPriorDocs(fileURLToPath(ROOT));
  const validation = validateDataset(doc, { split: SEALED_SPLIT, blind: true, commitment, expectBlind: true, priorDocs, enforceScale: false });
  if (!validation.ok) throw new Error(`Blind dataset failed validation: ${validation.errors.slice(0, 5).map(e => e.code).join(', ')}`);
  if (doc.queries.length < 600 || new Set(doc.facts.map(f => f.group_id)).size < 108) throw new Error('BLIND_SCALE_BELOW_PROTOCOL_MINIMUM');
  if (doc.queries.filter(q => q.language !== 'en').length / doc.queries.length < 0.2) throw new Error('BLIND_MULTILINGUAL_QUOTA_LOW');
  const vectorsPath = option('--blind-vectors');
  if (!vectorsPath) throw new Error('BLIND_VECTOR_FIXTURE_REQUIRED: supply the pinned blind vector fixture separately; no blind data is stored in this repository.');
  const vectorBytes = await readFile(vectorsPath);
  const fixture = JSON.parse(vectorBytes.toString('utf8'));
  if (fixture.corpus_sha256 !== sha256Hex(bytes)) throw new Error('BLIND_VECTOR_FIXTURE_HASH_MISMATCH');
  let crossEncoder = null;
  if (option('--cross-encoder-model') || option('--cross-encoder-manifest')) {
    if (!option('--cross-encoder-model') || !option('--cross-encoder-manifest')) throw new Error('Both --cross-encoder-model and --cross-encoder-manifest are required.');
    crossEncoder = await createCrossEncoder({ modelDir: option('--cross-encoder-model'), manifestPath: option('--cross-encoder-manifest') });
  }
  const measured = await measureSplit(SEALED_SPLIT, doc, fixture, { crossEncoder });
  console.log(JSON.stringify({
    answerability_blind: 'measured_once', blind: true,
    evidence: measured.resources.evidence,
    methods: Object.fromEntries(Object.entries(measured.summaries).map(([method, summary]) => {
      const { by_group: _byGroup, ...aggregate } = summary;
      return [method, aggregate];
    })),
    resources: measured.resources,
  }, null, 2));
}

async function main() {
  if (flag('--blind') || option('--blind-dataset') || option('--commitment')) {
    await runBlind();
    return;
  }
  const loaded = await loadAndValidateNonBlind();
  let crossEncoder = null;
  if (option('--cross-encoder-model') || option('--cross-encoder-manifest')) {
    if (!option('--cross-encoder-model') || !option('--cross-encoder-manifest')) throw new Error('Both --cross-encoder-model and --cross-encoder-manifest are required.');
    crossEncoder = await createCrossEncoder({ modelDir: option('--cross-encoder-model'), manifestPath: option('--cross-encoder-manifest') });
  }
  const targetSplits = splitOption === 'both' ? SPLITS : [splitOption];
  const bySplit = {};
  for (const split of targetSplits) {
    const measured = await measureSplit(split, loaded.docs[split], loaded.fixture[split], { crossEncoder });
    bySplit[split] = measured;
  }
  const report = buildReport(loaded, { bySplit, crossEncoder });
  if (flag('--write')) {
    await writeFile(new URL('./results.json', HERE), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ answerability_benchmark: 'written', splits: targetSplits, methods: Object.keys(report.splits[targetSplits[0]].methods).length }));
  } else if (flag('--check')) {
    let recorded;
    try { recorded = JSON.parse(await readFile(new URL('./results.json', HERE), 'utf8')); }
    catch { throw new Error('results.json is missing: run with --write first.'); }
    if (JSON.stringify(stripVolatile(recorded)) !== JSON.stringify(stripVolatile(report))) {
      throw new Error('Recorded Answerability benchmark results differ from a fresh run.');
    }
    console.log(JSON.stringify({ answerability_benchmark: 'match', splits: targetSplits }));
  } else if (flag('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const lines = ['Answerability benchmark (development/validation diagnostic; blind not authored)', ''];
    for (const [split, entry] of Object.entries(report.splits)) {
      lines.push(`## ${split}`);
      lines.push('| Method | Effective Recall@3 | Supported coverage | Correct abstention | Uncertain (ans/unans/expected) | Leaks |');
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
      for (const [method, s] of Object.entries(entry.methods)) {
        const f = v => v === null ? '–' : v.toFixed(3);
        lines.push(`| ${methodLabels[method]} | ${f(s.effective_supported_recall_at_3)} | ${f(s.supported_coverage)} | ${f(s.abstention_rate)} | ${s.uncertain_answerable}/${s.uncertain_unanswerable}/${s.expected_uncertain} | ${s.leaks} |`);
      }
      lines.push('');
    }
    console.log(lines.join('\n'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

/**
 * Reproducible offline runner for the deterministic Answerability Engine
 * experiment. It runs only on the topic-disjoint calibration/validation sets
 * of evals/retrieval/calibration/corpus.json. It never opens or runs Holdout
 * v2/v3. No model, network or live inference is used; vectors are committed
 * fixtures and the ledger is in-memory native SQLite.
 *
 * Usage:
 *   node --experimental-sqlite evals/retrieval/experiments/answerability-run.mjs calibration
 *   node --experimental-sqlite evals/retrieval/experiments/answerability-run.mjs validation
 *   ... [--check]   compare to answerability-results.json when present
 *   ... [--write]   write/update only the current stage in that file
 *
 * Output contains aggregate metrics and hashes only: no query text, labels,
 * result IDs or excluded/excluded-style metadata.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from '../harness.mjs';
import { writer } from '../../../test/memory/testkit.mjs';
import { searchFacts } from '../../../src/memory/indexer.mjs';
import { recallAt, wilson95 } from '../metrics.mjs';
import {
  ANSWERABILITY_ENGINE_VERSION, ANSWERABILITY_RESULT_FORMAT,
  DEFAULT_ANSWERABILITY_POLICY, evaluateAnswerability, normalizeAnswerabilityPolicy,
} from './answerability-engine.mjs';
import { applyAnswerShape } from './answer-shape.mjs';
import { applySupportPolicy } from './support-policy.mjs';

const stage = process.argv[2];
const flags = process.argv.slice(3);
if (!['calibration', 'validation'].includes(stage)
  || flags.some(f => !['--check', '--write', '--json'].includes(f)) || flags.includes('--write') && flags.includes('--check')) {
  throw new Error('Usage: answerability-run.mjs calibration|validation [--json] [--check|--write]');
}
const here = new URL('./', import.meta.url);
const read = async name => JSON.parse(await readFile(new URL(name, here), 'utf8'));
const readText = async name => readFile(new URL(name, here));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const LIMIT = 5, COLLECTION = 'shared';
// Published development-selected BGE-M3 threshold (0.50). Kept fixed; never
// re-selected on validation or holdout.
const BASELINE_MIN_SIMILARITY = 0.5;
const RAW_MIN_SIMILARITY = BASELINE_MIN_SIMILARITY - 0.1;

const corpusBytes = await readFile(new URL('../calibration/corpus.json', import.meta.url));
const corpus = JSON.parse(corpusBytes);
const fixture = await read('../calibration/vectors.bge-m3.json');
if (fixture.corpus_sha256 !== sha256(corpusBytes)) throw new Error('Calibration vector hash mismatch.');

const engineBytes = await readText('./answerability-engine.mjs');
const implementationSha = sha256(engineBytes);
let frozen = null;
try { frozen = await read('./answerability-engine.json'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
if (stage === 'validation') {
  if (!frozen) throw new Error('Validation requires the calibration-frozen answerability-engine.json policy.');
  if (frozen.implementation_sha256 !== implementationSha) throw new Error('Frozen implementation hash mismatch.');
  if (frozen.format !== 'shared-memory-answerability-policy-v1') throw new Error('Frozen policy format mismatch.');
}
const policy = normalizeAnswerabilityPolicy(frozen?.policy ?? DEFAULT_ANSWERABILITY_POLICY);
if (stage === 'calibration' && frozen && frozen.policy && JSON.stringify(normalizeAnswerabilityPolicy(frozen.policy)) !== JSON.stringify(policy)) {
  throw new Error('Frozen policy was rejected by the current implementation.');
}

const belongs = r => corpus.topics[r.topic] === stage;
const facts = corpus.facts.filter(belongs);
const queries = corpus.queries.filter(r => belongs(r) && r.split === stage);
const versionMap = new Map(facts.map(f => [f.id, (f.history?.length ?? 0) + 1]));
const isLeak = c => versionMap.get(c.id) !== c.version;

async function retrieve(env, minSimilarity) {
  const rows = [];
  for (const q of queries) {
    const r = await searchFacts(env.db, writer(), { collection: COLLECTION, query: q.query, mode: 'hybrid', limit: LIMIT },
      { embedding: env.search.embedding, vectors: env.search.vectors, minSimilarity, exactLookup: true });
    rows.push({ query: q.query, relevant: q.relevant, candidates: r.candidates });
  }
  return rows;
}

function recall3(ids, relevant) { return recallAt(ids, relevant, 3); }

function summarizeMethod(rows, resultFactory) {
  const answerable = rows.filter(r => r.relevant.length);
  const unanswerable = rows.filter(r => !r.relevant.length);
  const outs = rows.map(r => resultFactory(r));
  let recallSum = 0, baselineRecallSum = 0, mrrSum = 0;
  let uncertainAnswerable = 0, uncertainUnanswerable = 0;
  let supportedAnswerable = 0, supportedUnanswerable = 0;
  let abstainedAnswerable = 0, abstainedUnanswerable = 0;
  let errorsFalseNegative = 0, errorsFalsePositive = 0;
  let leaked = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], out = outs[i];
    const ids = out.status === 'supported' || out.status === undefined ? out.candidates.map(c => c.id) : [];
    baselineRecallSum += r.relevant.length ? recall3(r.candidates.map(c => c.id), r.relevant) : 0;
    leaked += (out.candidates ?? []).filter(isLeak).length;
    if (r.relevant.length) {
      recallSum += recall3(ids, r.relevant);
      const rank = ids.findIndex(id => r.relevant.includes(id));
      mrrSum += rank < 0 ? 0 : 1 / (rank + 1);
      if (out.status === 'supported' || out.status === undefined) {
        supportedAnswerable++;
        if (recall3(ids, r.relevant) < 1) errorsFalseNegative++;
      } else {
        errorsFalseNegative++;
        if (out.status === 'uncertain') uncertainAnswerable++;
        else abstainedAnswerable++;
      }
    } else {
      if (out.status === 'uncertain') uncertainUnanswerable++;
      else if (out.status === 'abstained' || (out.status === undefined && !ids.length)) abstainedUnanswerable++;
      else if ((out.status === 'supported' || out.status === undefined) && ids.length) {
        supportedUnanswerable++;
        errorsFalsePositive++;
      }
    }
  }
  const nA = answerable.length, nU = unanswerable.length;
  const supportedIds = row => {
    const out = outs[rows.indexOf(row)];
    return out.status === 'supported' || out.status === undefined ? out.candidates.map(c => c.id) : [];
  };
  return {
    queries: rows.length, answerable: nA, unanswerable: nU,
    baseline_recall_at_3: nA ? baselineRecallSum / nA : null,
    recall_at_3: nA ? recallSum / nA : null,
    mrr: nA ? mrrSum / nA : null,
    answerable_supported: supportedAnswerable,
    answerable_uncertain: uncertainAnswerable,
    answerable_abstained: abstainedAnswerable,
    unanswerable_supported: supportedUnanswerable,
    unanswerable_uncertain: uncertainUnanswerable,
    unanswerable_abstained: abstainedUnanswerable,
    abstention_rate: nU ? abstainedUnanswerable / nU : null,
    abstention_wilson_95: wilson95(abstainedUnanswerable, nU),
    supported_recall_at_3_wilson_95: answerable.every(r => r.relevant.length === 1)
      ? wilson95(answerable.filter(r => recall3(supportedIds(r), r.relevant) === 1).length, nA)
      : null,
    uncertain_answerable: uncertainAnswerable, uncertain_unanswerable: uncertainUnanswerable,
    uncertain_total: uncertainAnswerable + uncertainUnanswerable,
    errors: { false_negative_answerable: errorsFalseNegative, false_positive_unanswerable: errorsFalsePositive },
    leaked,
  };
}

const env = await build(fixture, { facts, excluded: [] });
let report;
try {
  const baselineRows = await retrieve(env, BASELINE_MIN_SIMILARITY);
  const rawRows = await retrieve(env, RAW_MIN_SIMILARITY);
  const answerShapeFrozen = await read('./answer-shape.json');
  if (answerShapeFrozen.implementation_sha256 !== sha256(await readText('./answer-shape.mjs'))) throw new Error('Frozen answer-shape implementation hash mismatch.');
  const supportFrozen = await read('./support-score.json');
  if (supportFrozen.implementation_sha256 !== sha256(await readText('./support-policy.mjs'))) throw new Error('Frozen support-score implementation hash mismatch.');

  const engineOutputs = baselineRows.map(r => evaluateAnswerability(r.query, r.candidates, { policy }));
  let reasonTotals = {};
  const frameCounts = {};
  for (const o of engineOutputs) {
    for (const [k, v] of Object.entries(o.diagnostics.reasons)) reasonTotals[k] = (reasonTotals[k] ?? 0) + v;
    for (const f of o.diagnostics.frames) frameCounts[f] = (frameCounts[f] ?? 0) + 1;
  }
  const engineSummary = summarizeMethod(baselineRows, (r) => {
    const i = baselineRows.indexOf(r);
    const out = engineOutputs[i];
    return { status: out.status, candidates: out.candidates };
  });
  const baselineSummary = summarizeMethod(baselineRows, r => ({ candidates: r.candidates }));
  const answerShapeSummary = summarizeMethod(baselineRows, r => ({ candidates: applyAnswerShape(r.candidates, r.query, answerShapeFrozen.policy) }));
  const supportSummary = summarizeMethod(rawRows, r => ({ candidates: applySupportPolicy(r.candidates, { query: r.query, policy: supportFrozen.policy }).candidates }));

  const targets = {
    abstention_gt_80: engineSummary.abstention_rate !== null && engineSummary.abstention_rate > 0.8,
    recall_at_3_gt_95: engineSummary.recall_at_3 !== null && engineSummary.recall_at_3 > 0.95,
    zero_leaks: engineSummary.leaked === 0 && baselineSummary.leaked === 0 && answerShapeSummary.leaked === 0 && supportSummary.leaked === 0,
  };
  report = {
    format: 'shared-memory-answerability-run-v1',
    stage,
    engine_version: ANSWERABILITY_ENGINE_VERSION,
    result_format: ANSWERABILITY_RESULT_FORMAT,
    implementation_sha256: implementationSha,
    policy_sha256: sha256(JSON.stringify(policy)),
    policy,
    scope: {
      fictional_corpus: true, live_inference: false, network: false,
      corpus: 'evals/retrieval/calibration/corpus.json', split: stage,
      topic_disjoint_topics: Object.entries(corpus.topics).filter(([, s]) => s === stage).map(([t]) => t).sort(),
      result_limit: LIMIT, baseline_min_similarity: BASELINE_MIN_SIMILARITY, raw_min_similarity_for_support_replay: RAW_MIN_SIMILARITY,
      holdout_used: false, calibration_topics: Object.entries(corpus.topics).filter(([, s]) => s === 'calibration').map(([t]) => t).sort(),
    },
    sets: {
      baseline_hybrid: baselineSummary,
      frozen_support_score: supportSummary,
      frozen_answer_shape: answerShapeSummary,
      answerability_engine: engineSummary,
    },
    diagnostics: { reason_totals: reasonTotals, frame_counts: frameCounts },
    targets,
    targets_met: Object.values(targets).every(Boolean),
  };
} finally { env.db.close(); }

const resultsPath = new URL('./answerability-results.json', import.meta.url);
if (flags.includes('--check')) {
  const recorded = JSON.parse(await readFile(resultsPath, 'utf8'));
  if (JSON.stringify(recorded.stages?.[stage]) !== JSON.stringify(report)) throw new Error(`Recorded ${stage} results differ.`);
  console.log(JSON.stringify({ answerability_check: 'ok', stage, targets_met: report.targets_met }));
} else if (flags.includes('--write')) {
  let recorded = { format: 'shared-memory-answerability-results-v1', stages: {} };
  try { recorded = JSON.parse(await readFile(resultsPath, 'utf8')); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  recorded.stages = { ...recorded.stages, [stage]: report };
  await writeFile(resultsPath, JSON.stringify(recorded, null, 2) + '\n');
  console.log(JSON.stringify({ answerability_write: 'ok', stage, targets_met: report.targets_met }));
} else {
  console.log(JSON.stringify(report, null, 2));
}

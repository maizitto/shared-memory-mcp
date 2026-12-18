/**
 * Offline experiments only. Calibration is the default and does not open a
 * holdout fixture. Validation and final use a fixed policy, never a search.
 * All modes print aggregate metrics, never queries, labels or result IDs.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from '../harness.mjs';
import { summarize } from '../metrics.mjs';
import { writer } from '../../../test/memory/testkit.mjs';
import { searchFacts } from '../../../src/memory/indexer.mjs';
import { ANSWER_FRAMES, applyAnswerShape } from './answer-shape.mjs';
import { applySupportPolicy } from './support-policy.mjs';

const [stage = 'calibration', experiment = 'answer-shape', ...extra] = process.argv.slice(2);
if (extra.length || !['calibration', 'validation', 'final'].includes(stage)
  || !['answer-shape', 'support-score'].includes(experiment) || (stage === 'calibration' && experiment !== 'answer-shape')) {
  throw new Error('Usage: run.mjs [calibration|validation|final] [answer-shape|support-score] (support-score replays its prior freeze only)');
}
const path = name => new URL(name, import.meta.url);
const read = async name => JSON.parse(await readFile(path(name), 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const published = await read('../results.json');
const threshold = published.models.find(m => m.label === 'BGE-M3').selected_threshold;
const limit = 5;

async function load(corpusPath, vectorPath) {
  const bytes = await readFile(path(corpusPath));
  const fixture = await read(vectorPath);
  if (fixture.corpus_sha256 !== sha(bytes)) throw new Error(`Vector hash mismatch for ${corpusPath}`);
  return { corpus: JSON.parse(bytes), fixture };
}

async function retrieve(fixture, corpus, queries, minSimilarity = threshold) {
  const env = await build(fixture, corpus);
  try {
    const rows = [];
    for (const q of queries) {
      const r = await searchFacts(env.db, writer(), { collection: 'shared', query: q.query, mode: 'hybrid', limit },
        { embedding: env.search.embedding, vectors: env.search.vectors, minSimilarity, exactLookup: true });
      rows.push({ query: q.query, topic: q.topic, relevant: q.relevant, candidates: r.candidates });
    }
    return rows;
  } finally { env.db.close(); }
}

function measure(rows, apply = r => r.candidates, facts = []) {
  const versions = new Map(facts.map(f => [f.id, (f.history?.length ?? 0) + 1]));
  return summarize(rows.map(r => {
    const results = apply(r);
    return { relevant: r.relevant, result_ids: results.map(c => c.id), results };
  }), { isLeak: c => versions.get(c.id) !== c.version, wilsonIntervals: true });
}

function choose(rows, facts) {
  const topics = [...new Set(rows.map(r => r.topic))].sort();
  const groups = topics.map(t => rows.filter(r => r.topic === t));
  const baseline = groups.map(group => measure(group, undefined, facts));
  // Frames are mutually exclusive. Cache singleton vetoes and combine them
  // without re-parsing each query across the subset grid.
  let best, evaluated = 0;
  for (const matchModifier of [false, true]) {
    const vetoes = ANSWER_FRAMES.map(frame => new Set(rows.filter(r => r.candidates.length
      && !applyAnswerShape(r.candidates, r.query, { frames: [frame], matchModifier }).length)));
    for (let mask = 0; mask < 2 ** ANSWER_FRAMES.length; mask++) {
      const selected = vetoes.filter((_, i) => mask & (1 << i));
      const apply = r => selected.some(set => set.has(r)) ? [] : r.candidates;
      const scores = groups.map(group => measure(group, apply, facts));
      evaluated++;
      if (scores.some((s, i) => s.recall_at_3 < baseline[i].recall_at_3 || s.leaked)) continue;
      const macro = scores.reduce((sum, s) => sum + s.abstained / s.unanswerable, 0) / scores.length;
      const overall = scores.reduce((sum, s) => sum + s.abstained, 0);
      const frames = ANSWER_FRAMES.filter((_, i) => mask & (1 << i));
      const policy = { frames, matchModifier };
      if (!best || macro > best.macro || (macro === best.macro && (overall > best.overall
        || (overall === best.overall && frames.length < best.policy.frames.length)))) {
        best = { policy, macro, overall };
      }
    }
  }
  return { ...best, evaluated };
}

const report = { stage, experiment, baseline_min_similarity: threshold, result_limit: limit, sets: {} };
const frozen = stage === 'calibration' ? null : await read(`./${experiment}.json`);
const implementation = sha(await readFile(path(`./${experiment === 'answer-shape' ? experiment : 'support-policy'}.mjs`)));
if (frozen?.implementation_sha256 && frozen.implementation_sha256 !== implementation) throw new Error('Frozen implementation hash mismatch');
const getPolicy = policy => experiment === 'answer-shape'
  ? r => applyAnswerShape(r.candidates, r.query, policy)
  : r => applySupportPolicy(r.candidates, { query: r.query, policy }).candidates;

async function evaluate(name, fixture, corpus, queries) {
  const baseline = await retrieve(fixture, corpus, queries);
  const raw = experiment === 'answer-shape' ? baseline : await retrieve(fixture, corpus, queries, threshold - 0.1);
  if (stage === 'calibration') {
    report.selection = choose(raw, corpus.facts);
    report.policy = report.selection.policy;
  }
  report.sets[name] = {
    baseline: measure(baseline, undefined, corpus.facts),
    experiment: measure(raw, getPolicy(report.policy), corpus.facts),
  };
}

if (frozen) report.policy = frozen.policy;
if (stage === 'final') {
  const { corpus, fixture } = await load('../corpus.json', '../vectors.bge-m3.json');
  const { fresh, inputHashes } = await import('../v3/prepare.mjs');
  const stats = await read('../v3/statistics.json');
  // The committed v3 runner binds approved facts and vector fixtures. No
  // per-query output is emitted on this path.
  const added = await read('../v3/bge-m3.json');
  await evaluate('holdout_v2', fixture, corpus, corpus.queries.filter(q => q.split === 'holdout'));
  await evaluate('holdout_v3', { ...added, vectors: { ...fixture.vectors, ...added.vectors } },
    { facts: fresh.facts, excluded: [] }, fresh.queries);
  report.fixture_hashes = inputHashes();
  const published2 = published.rows.find(r => r.key === 'hybrid:BGE-M3').holdout;
  const published3 = stats.v3base.modes['hybrid:BGE-M3'].all;
  const reproduces = (actual, expected) => actual.abstained === expected.abstained
    && Math.abs(actual.recall_at_3 - expected.recall_at_3) < 1e-3;
  const v2 = report.sets.holdout_v2, v3 = report.sets.holdout_v3;
  report.targets = {
    baseline_reproduced: reproduces(v2.baseline, published2) && reproduces(v3.baseline, published3),
    zero_leaks: [v2, v3].every(s => !s.baseline.leaked && !s.experiment.leaked),
    no_v2_regression: v2.experiment.recall_at_3 >= v2.baseline.recall_at_3 && v2.experiment.abstained >= v2.baseline.abstained,
    v3_recall: v3.experiment.recall_at_3 > 0.95,
    v3_abstention: v3.experiment.abstained / v3.experiment.unanswerable > 0.8,
  };
  if (!Object.values(report.targets).every(Boolean)) process.exitCode = 1;
} else {
  const { corpus, fixture } = await load('../calibration/corpus.json', '../calibration/vectors.bge-m3.json');
  const belongs = r => corpus.topics[r.topic] === stage;
  await evaluate(stage, fixture, { facts: corpus.facts.filter(belongs), excluded: [] },
    corpus.queries.filter(r => belongs(r) && r.split === stage));
}
report.implementation_sha256 = implementation;
report.policy_sha256 = sha(JSON.stringify(report.policy));
console.log(JSON.stringify(report, null, 2));

/**
 * Calibrated abstention evaluation: Hybrid BGE-M3 baseline vs the same retrieval with a calibrated abstention policy.
 * Offline and deterministic: committed vectors, in-memory SQLite, no model inference, no network, no timings.
 * The policy is chosen ONLY on the 27 development questions of the v2 corpus. Holdout v2 (27) and holdout v3 (180)
 * are measured afterwards and never used for any choice. Labels and corpora are read, never modified.
 *
 *   node --experimental-sqlite evals/retrieval/abstention.mjs            print the tables
 *   node --experimental-sqlite evals/retrieval/abstention.mjs --json     print the full report
 *   node --experimental-sqlite evals/retrieval/abstention.mjs --check    fail unless the claims below hold
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { build } from './harness.mjs';
import { writer } from '../../test/memory/testkit.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { applyAbstentionGate, calibrateAbstentionPolicy, DEFAULT_CALIBRATION_GRID } from '../../src/memory/abstention.mjs';
import { summarize, recallAt, wilsonScore } from './metrics.mjs';
import { fresh } from './v3/prepare.mjs';

const here = new URL('./', import.meta.url);
const flags = process.argv.slice(2);
if (flags.length > 1 || flags.some(f => !['--json', '--check'].includes(f))) throw new Error('Use one of --json or --check.');
const read = async name => JSON.parse(await readFile(new URL(name, here), 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const LIMIT = 5, COLLECTION = 'shared';
/** Raw retrieval uses the lowest similarity any policy floor can take; the policy raises it from there. */
const RAW_MIN_SIMILARITY = Math.min(...DEFAULT_CALIBRATION_GRID.hybridFloor, ...DEFAULT_CALIBRATION_GRID.semanticOnlyFloor) - 0.1;

const corpusBytes = await readFile(new URL('corpus.json', here)), corpus = JSON.parse(corpusBytes);
const fixture = await read('vectors.bge-m3.json');
if (fixture.corpus_sha256 !== sha256(corpusBytes)) throw new Error('vectors.bge-m3.json was computed for another corpus version.');
const published = await read('results.json'), statistics = await read('v3/statistics.json');
const baselineThreshold = published.models.find(m => m.label === 'BGE-M3').selected_threshold;
const v3Added = await read('v3/bge-m3.json');
const v3Fixture = { ...v3Added, vectors: { ...fixture.vectors, ...v3Added.vectors } };

async function retrieve(env, queries, { minSimilarity, abstentionPolicy = null, lexicalIndex = false }) {
  const rows = [];
  for (const q of queries) {
    const r = await searchFacts(env.db, writer(), { collection: COLLECTION, query: q.query, mode: 'hybrid', limit: LIMIT },
      { embedding: env.search.embedding, vectors: env.search.vectors, minSimilarity, exactLookup: true, lexicalIndex, abstentionPolicy });
    rows.push({ id: q.id, query: q.query, split: q.split, category: q.category, relevant: q.relevant, method: r.method, degraded: r.degraded ?? false,
      candidates: r.candidates, result_ids: r.candidates.map(c => c.id), results: r.candidates.map(c => ({ id: c.id, version: c.version })) });
  }
  return rows;
}

const versions = new Map([...corpus.facts].map(f => [f.id, (f.history?.length ?? 0) + 1]));
const versionsV3 = new Map(fresh.facts.map(f => [f.id, (f.history?.length ?? 0) + 1]));
const leak = map => candidate => map.get(candidate.id) !== candidate.version;

function measure(rows, versionMap) {
  const s = summarize(rows, { isLeak: leak(versionMap), wilsonIntervals: true });
  if (!s.recall_at_3_wilson_95) {
    // Multi-fact labels: recall is a mean of fractions, not a binomial. Same approximate joint band as v3/report.mjs.
    const pos = rows.filter(r => r.relevant.length), recall = pos.map(r => recallAt(r.result_ids, r.relevant, 3));
    const parts = [recall.filter(x => x > 0), recall.filter(x => x === 1)].map(hits => wilsonScore(hits.length, pos.length, 2.241402727604947));
    s.recall_at_3_wilson_95 = { lower: (parts[0].lower + parts[1].lower) / 2, upper: (parts[0].upper + parts[1].upper) / 2, joint: true };
  }
  return s;
}

const envs = [];
try {
  const env2 = await build(fixture, corpus); envs.push(env2);
  const env3 = await build(v3Fixture, { facts: fresh.facts, excluded: [] }); envs.push(env3);
  const development = corpus.queries.filter(q => q.split === 'development'), holdout2 = corpus.queries.filter(q => q.split === 'holdout');

  // 1. Calibration: development questions only.
  const devRaw = await retrieve(env2, development, { minSimilarity: RAW_MIN_SIMILARITY });
  const calibration = calibrateAbstentionPolicy(devRaw.map(r => ({ query: r.query, relevant: r.relevant, candidates: r.candidates })));
  const policy = calibration.policy;

  // 2. Measurement on holdout v2 and holdout v3.
  const sets = [['holdout_v2', env2, holdout2, versions], ['holdout_v3', env3, fresh.queries, versionsV3]];
  const report = { format: 'shared-memory-abstention-eval-v1', scope: { fictional_corpus: true, live_inference: false, network: false, calibration_split: 'development (27 v2 questions)',
    holdout_used_for_choices: false, raw_min_similarity: RAW_MIN_SIMILARITY, baseline_min_similarity: baselineThreshold, result_limit: LIMIT },
    policy, calibration: { evaluated: calibration.evaluated, objective: calibration.objective, development: calibration.development, ungated_development: calibration.ungated_development }, sets: {} };
  for (const [name, env, queries, versionMap] of sets) {
    const baseline = await retrieve(env, queries, { minSimilarity: baselineThreshold });
    const calibrated = await retrieve(env, queries, { minSimilarity: RAW_MIN_SIMILARITY, abstentionPolicy: policy });
    // The pure gate over raw candidates must equal the search path, and the derived lexical index must rank the same way.
    const raw = await retrieve(env, queries, { minSimilarity: RAW_MIN_SIMILARITY });
    const offline = raw.map(r => applyAbstentionGate(r.candidates, { query: r.query, mode: 'hybrid', policy }).candidates.map(c => c.id));
    const mismatch = calibrated.findIndex((r, i) => JSON.stringify(r.result_ids) !== JSON.stringify(offline[i]));
    if (mismatch >= 0) throw new Error(`Search with abstentionPolicy differs from the offline gate on ${calibrated[mismatch].id}.`);
    const indexed = await retrieve(env, queries, { minSimilarity: RAW_MIN_SIMILARITY, abstentionPolicy: policy, lexicalIndex: true });
    const diff = indexed.findIndex((r, i) => JSON.stringify(r.result_ids) !== JSON.stringify(calibrated[i].result_ids));
    if (diff >= 0) throw new Error(`Derived lexical index ranks ${indexed[diff].id} differently with the abstention policy.`);
    // Ablation for reading the result only: the chosen policy with its margin gate switched off. It is never selected or tuned.
    const ablation = await retrieve(env, queries, { minSimilarity: RAW_MIN_SIMILARITY, abstentionPolicy: { ...policy, minMargin: 0 } });
    const emptied = calibrated.filter(r => r.relevant.length && !r.result_ids.length).length;
    report.sets[name] = { queries: queries.length, answerable_emptied_by_policy: emptied, baseline: measure(baseline, versionMap), calibrated: measure(calibrated, versionMap), ablation_margin_off: measure(ablation, versionMap),
      rows: calibrated.map((r, i) => ({ query: r.id, baseline_ids: baseline[i].result_ids, calibrated_ids: r.result_ids })) };
  }

  const claims = [];
  const v3 = report.sets.holdout_v3, v2 = report.sets.holdout_v2;
  const published3 = statistics.v3base.modes['hybrid:BGE-M3'].all, published2 = published.rows.find(r => r.key === 'hybrid:BGE-M3').holdout;
  const check = (name, ok, detail) => claims.push({ name, ok: !!ok, detail });
  check('baseline v3 reproduces the published run', v3.baseline.abstained === published3.abstained && Math.abs(v3.baseline.recall_at_3 - published3.recall_at_3) < 1e-3, `${v3.baseline.abstained}/${v3.baseline.unanswerable}`);
  check('baseline v2 reproduces the published run', v2.baseline.abstained === published2.abstained && Math.abs(v2.baseline.recall_at_3 - published2.recall_at_3) < 1e-3, `${v2.baseline.abstained}/${v2.baseline.unanswerable}`);
  check('no leaked result (baseline and calibrated, v2 and v3)', [v2, v3].every(s => s.baseline.leaked === 0 && s.calibrated.leaked === 0), 'Leaked=0');
  check('abstention on holdout v3 improves clearly over the baseline', v3.calibrated.abstained >= v3.baseline.abstained + 5, `${v3.baseline.abstained} -> ${v3.calibrated.abstained} of ${v3.baseline.unanswerable}`);
  check('Recall@3 on holdout v3 stays high', v3.calibrated.recall_at_3 >= v3.baseline.recall_at_3 - 0.1, `${v3.baseline.recall_at_3.toFixed(3)} -> ${v3.calibrated.recall_at_3.toFixed(3)}`);
  check('Recall@3 on holdout v2 stays high', v2.calibrated.recall_at_3 >= v2.baseline.recall_at_3 - 0.1, `${v2.baseline.recall_at_3.toFixed(3)} -> ${v2.calibrated.recall_at_3.toFixed(3)}`);
  report.claims = claims;

  if (flags[0] === '--json') process.stdout.write(JSON.stringify(report, (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v, 2) + '\n');
  else {
    console.log(markdown(report));
    if (flags[0] === '--check') {
      const failed = claims.filter(c => !c.ok);
      if (failed.length) { console.error(`Failed claims: ${failed.map(c => `${c.name} (${c.detail})`).join('; ')}`); process.exitCode = 1; }
      else console.log(JSON.stringify({ abstention_eval: 'ok', claims: claims.length }));
    }
  }
} finally { for (const env of envs) env.db.close(); }

function markdown(report) {
  const f = v => v === null ? '–' : v.toFixed(3);
  const ci = c => c ? `${f(c.lower)}–${f(c.upper)}` : '–';
  const lines = [
    '# Calibrated abstention: Hybrid BGE-M3', '',
    `Policy chosen on the ${report.scope.calibration_split} only (${report.calibration.evaluated} candidate policies):`, '',
    '```json', JSON.stringify(report.policy), '```', '',
    `Development: Recall@3 ${f(report.calibration.ungated_development.recall_at_3)} -> ${f(report.calibration.development.recall_at_3)}, abstained ${report.calibration.ungated_development.abstained} -> ${report.calibration.development.abstained} of ${report.calibration.development.unanswerable}.`, '',
    `Baseline: hybrid, similarity threshold ${report.scope.baseline_min_similarity}, no policy. Calibrated: hybrid, raw similarity ${report.scope.raw_min_similarity}, policy above. Up to ${report.scope.result_limit} results.`, '',
    '| Set | Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Leaked |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const [name, set] of Object.entries(report.sets)) for (const [label, s] of [['Baseline', set.baseline], ['Calibrated', set.calibrated], ['Ablation: margin gate off (not chosen)', set.ablation_margin_off]]) {
    lines.push(`| ${name} (${set.queries}) | ${label} | ${f(s.recall_at_1)} | ${f(s.recall_at_3)} | ${ci(s.recall_at_3_wilson_95)} | ${f(s.mrr)} | ${s.abstained}/${s.unanswerable} | ${ci(s.abstention_wilson_95)} | ${s.leaked} |`);
  }
  lines.push('', ...Object.entries(report.sets).map(([n, s]) => `Answerable questions left with no result by the calibrated policy, ${n}: ${s.answerable_emptied_by_policy}.`));
  lines.push('', ...report.claims.map(c => `- ${c.ok ? 'PASS' : 'FAIL'}: ${c.name} (${c.detail})`));
  return lines.join('\n');
}

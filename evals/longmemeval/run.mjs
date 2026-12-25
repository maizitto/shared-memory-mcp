#!/usr/bin/env node
/**
 * LongMemEval-S retrieval benchmark of the local search. See docs/benchmarks.md.
 *   node --experimental-sqlite evals/longmemeval/run.mjs --data FILE --config lexical|builtin
 */
import { fork, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync, realpathSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { wilson95 } from '../retrieval/metrics.mjs';
import { isAbstention, hasUserEvidence, isScored, stratifiedSample } from './lib.mjs';

export const DATASET_SHA256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..');
const USAGE = `Usage: node --experimental-sqlite evals/longmemeval/run.mjs --data FILE --config lexical|builtin
  [--granularity turn|session] [--workers N] [--sample N --seed S] [--cache DIR] [--models-dir DIR] [--write]
  Testing only: [--any-data] [--provider-module FILE] [--out FILE]`;

const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
const quantile = (list, q) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] : null;
};
const proportion = (rows, key) => {
  const hits = rows.reduce((n, r) => n + r[key], 0);
  return { value: mean(rows.map(r => r[key])), hits, wilson95: wilson95(hits, rows.length) };
};
const scores = rows => ({
  questions: rows.length,
  'recall_any@5': proportion(rows, 'any5'),
  'recall_all@5': mean(rows.map(r => r.all5)),
  'ndcg_any@5': mean(rows.map(r => r.ndcg5)),
  'recall_any@10 (at most 10 returned facts)': proportion(rows, 'any10')
});

/** Counts that explain a lexical result: which word rule or cap kept the evidence out. */
export function explainWords(rows) {
  const count = test => rows.filter(test).length;
  const partial = rows.filter(r => r.partial);
  return {
    strict_returned_nothing: count(r => r.words.strict_count === 0),
    partial_fallback_used: partial.length,
    miss_at_5: count(r => !r.any5),
    miss_at_5_strict_excluded_all_evidence: count(r => !r.any5 && r.words.strict_count > 0 && r.words.strict_first === 0),
    miss_at_5_strict_ranked_evidence_below_5: count(r => !r.any5 && r.words.strict_first > 0),
    miss_at_5_partial: partial.filter(r => !r.any5).length,
    miss_at_5_partial_no_topic_word_in_evidence: partial.filter(r => !r.any5 && r.words.partial_first === 0).length,
    partial_cap_hid_evidence_ranked_4_to_10: partial.filter(r => !r.any10 && r.words.partial_first > 3 && r.words.partial_first <= 10).length,
    partial_cap_hid_evidence_ranked_after_10: partial.filter(r => !r.any10 && r.words.partial_first > 10).length,
    evidence_shares_no_word_with_question: count(r => r.words.any_word_first === 0)
  };
}

export function summarize(rows) {
  const types = [...new Set(rows.map(r => r.type))].sort();
  return {
    overall: scores(rows),
    by_type: Object.fromEntries(types.map(type => [type, scores(rows.filter(r => r.type === type))])),
    search_ms: { median: quantile(rows.map(r => r.search_ms), 0.5), p95: quantile(rows.map(r => r.search_ms), 0.95) },
    returned_facts: {
      mean: mean(rows.map(r => r.returned)),
      distribution: Object.fromEntries([...new Set(rows.map(r => r.returned))].sort((a, b) => a - b).map(n => [n, rows.filter(r => r.returned === n).length]))
    },
    no_result_questions: rows.filter(r => r.returned === 0).length,
    ...(rows.every(r => r.words) && { words: explainWords(rows) })
  };
}

/** Runs the entries in `workers` processes, one question at a time each. Results keep the input order. */
export async function runEntries(entries, { workers = 3, onProgress = () => {}, ...options }) {
  const results = new Array(entries.length);
  const queue = entries.slice();
  const children = [];
  let next = 0, done = 0, fingerprint = null;
  try {
    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, entries.length)) }, () => new Promise((ok, fail) => {
      const child = fork(resolve(here, 'worker.mjs'), [], { serialization: 'advanced' });
      children.push(child);
      let current, finished = false;
      const feed = () => {
        if (next >= queue.length) { finished = true; child.send({}); return; }
        current = next++;
        child.send({ entry: queue[current] });
        queue[current] = null;
      };
      child.on('message', message => {
        if (message.error) return fail(new Error(`${current === undefined ? 'setup' : entries[current].question_id}: ${message.error}`));
        if (message.ready) fingerprint = message.fingerprint;
        else { results[current] = message.outcome; onProgress(++done, entries.length); }
        feed();
      });
      child.on('error', fail);
      child.on('exit', code => finished && code === 0 ? ok() : fail(new Error(`Worker stopped (${code})`)));
      child.send({ options });
    })));
  } finally { for (const child of children) if (child.exitCode === null) child.kill(); }
  return { results, fingerprint };
}

const git = args => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const round = value => JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 10000) / 10000 : v));
const insideRepo = path => {
  let existing = resolve(path);
  const tail = [];
  while (!existsSync(existing)) { tail.unshift(existing.slice(dirname(existing).length + 1)); existing = dirname(existing); }
  const rel = relative(realpathSync(root), resolve(realpathSync(existing), ...tail));
  return !rel.startsWith('..') && !isAbsolute(rel);
};

async function main() {
  const { values: a } = parseArgs({ options: {
    data: { type: 'string' }, config: { type: 'string' }, granularity: { type: 'string', default: 'turn' }, workers: { type: 'string', default: '3' },
    sample: { type: 'string' }, seed: { type: 'string', default: '1' }, cache: { type: 'string' }, 'models-dir': { type: 'string' },
    write: { type: 'boolean', default: false }, 'any-data': { type: 'boolean', default: false }, 'provider-module': { type: 'string' }, out: { type: 'string' }
  } });
  const workers = Number(a.workers), seed = Number(a.seed), sample = a.sample === undefined ? null : Number(a.sample);
  if (!a.data || !['lexical', 'builtin'].includes(a.config) || !['turn', 'session'].includes(a.granularity) ||
      !Number.isInteger(workers) || workers < 1 || !Number.isInteger(seed) || (sample !== null && !(Number.isInteger(sample) && sample > 0))) throw new Error(USAGE);
  if (a.write && !a.out && (a['any-data'] || a['provider-module'])) throw new Error('Test options need --out to write results.');
  if (a.cache && insideRepo(a.cache)) throw new Error('--cache must be outside the repository.');

  const raw = readFileSync(a.data);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  if (!a['any-data'] && sha256 !== DATASET_SHA256) throw new Error(`Unexpected dataset hash ${sha256}`);
  const data = JSON.parse(raw.toString('utf8'));
  const skipped = { abstention: data.filter(isAbstention).length, no_user_evidence: data.filter(e => !isAbstention(e) && !hasUserEvidence(e)).length };
  const scored = data.filter(isScored);
  const entries = sample === null ? scored : stratifiedSample(scored, sample, seed);
  const commit = git(['rev-parse', 'HEAD']);
  const productModified = () => Boolean(git(['status', '--porcelain', '--', 'src', 'local']));
  const modifiedAtStart = productModified();
  data.length = 0;

  console.error(`${entries.length} questions (${skipped.abstention} abstention and ${skipped.no_user_evidence} without user evidence skipped), ${a.config}, ${a.granularity}, ${workers} workers`);
  const started = performance.now();
  const { results, fingerprint } = await runEntries(entries, {
    workers, config: a.config, granularity: a.granularity, cache: a.cache && resolve(a.cache), modelsDir: a['models-dir'] && resolve(a['models-dir']),
    providerModule: resolve(a['provider-module'] ?? resolve(root, 'local/embeddings/provider.mjs')),
    onProgress: (done, total) => {
      if (done % 20 && done !== total) return;
      const seconds = (performance.now() - started) / 1000;
      console.error(`${done}/${total}  ${seconds.toFixed(0)} s, about ${(seconds / done * (total - done)).toFixed(0)} s left`);
    }
  });
  const seconds = (performance.now() - started) / 1000;
  const summary = summarize(results);
  const run = round({
    config: a.config, granularity: a.granularity, limit: 10,
    search: a.config === 'lexical' ? 'exact ID + BM25 + partial words' : 'hybrid (exact ID + BM25 + embeddings), minSimilarity 0.35, partial words',
    ...(fingerprint && { embedding: fingerprint }),
    dataset: { name: 'longmemeval_s_cleaned', sha256 }, git_commit: commit, product_files_modified: modifiedAtStart || productModified(),
    node: process.version, date: new Date().toISOString().slice(0, 10), workers,
    ...(sample !== null && { sample, seed }),
    skipped, wall_seconds: seconds, seconds_per_question: seconds * Math.min(workers, entries.length) / entries.length,
    ...summary,
    outcomes: Object.fromEntries(results.map(({ question_id, type, words, ...rest }) => [question_id, rest]))
  });
  const { outcomes, ...shown } = run;
  console.log(JSON.stringify(shown, null, 1));
  if (a.write) {
    const out = resolve(a.out ?? resolve(here, 'results.json'));
    const stored = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : { runs: {} };
    stored.runs[[a.config, a.granularity, ...(sample === null ? [] : [`sample${sample}-seed${seed}`])].join('-')] = run;
    writeFileSync(`${out}.tmp`, JSON.stringify(stored, null, 1) + '\n');
    renameSync(`${out}.tmp`, out);
    console.error(`Wrote ${out}`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

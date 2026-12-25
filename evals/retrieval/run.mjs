/**
 * Retrieval evaluation: the same fictional questions through exact-ID, BM25, embedding and hybrid search.
 * Offline and deterministic: committed vectors, in-memory SQLite, no model inference, no network, no timings.
 *
 *   npm run eval              print the result tables
 *   npm run eval -- --write   update results.json and the tables in README.md / README.it.md
 *   npm run eval -- --check   fail if results.json or the README tables differ from a fresh run
 *   npm run eval -- --json    print the full report
 */
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { build, run } from './harness.mjs';
import { syncExperiment } from './v3/report.mjs';
import { syncLocalDefault } from './v3/local-default.mjs';
import { summarize, chooseThreshold, pairedDifferences } from './metrics.mjs';

const here = new URL('./', import.meta.url), root = new URL('../../', import.meta.url);
const flags = process.argv.slice(2);
if (flags.length > 1 || flags.some(f => !['--write', '--check', '--json'].includes(f))) throw new Error('Use one of --write, --check or --json.');
const LIMIT = 5;
const GRID = Array.from({ length: 13 }, (_, i) => Math.round((0.2 + i * 0.05) * 100) / 100);
const CATEGORIES = [['exact_id', 'Exact ID'], ['id_mention', 'ID in question'], ['keyword', 'Keyword'], ['paraphrase', 'Paraphrase'],
  ['cross_lingual', 'Italian → English'], ['correction', 'Corrected fact']];
const PAIRED_METRICS = [['recall_at_1', 'Recall@1'], ['recall_at_3', 'Recall@3'], ['mrr', 'MRR@5'], ['abstention', 'Abstention']];
const READMES = [['README.md', 'en'], ['README.it.md', 'it']], START = '<!-- eval-results:start -->', END = '<!-- eval-results:end -->';
const LOCAL_START = '<!-- local-default:start -->', LOCAL_END = '<!-- local-default:end -->';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const corpusBytes = await readFile(new URL('corpus.json', here)), corpus = JSON.parse(corpusBytes);
const models = [];
for (const file of (await readdir(here)).filter(name => /^vectors\.[a-z0-9-]+\.json$/.test(name)).sort()) {
  const fixture = JSON.parse(await readFile(new URL(file, here), 'utf8'));
  if (fixture.corpus_sha256 !== sha256(corpusBytes)) throw new Error(`${file} was computed for another corpus version: regenerate it.`);
  models.push({ file, fixture, label: fixture.label ?? fixture.model });
}
if (!models.length) throw new Error('No evals/retrieval/vectors.*.json file.');

// Only the current version of a visible fact may ever be returned.
const current = new Map(corpus.facts.map(f => [f.id, (f.history?.length ?? 0) + 1]));
const isLeak = candidate => current.get(candidate.id) !== candidate.version;

/** The derived D1 statistics must rank exactly like the canonical scan they replace. */
async function sameWithDerivedIndex(env, options, rows) {
  const indexed = await run(env, { ...options, lexicalIndex: true, queries: corpus.queries });
  const differs = indexed.find((r, i) => JSON.stringify(r.result_ids) !== JSON.stringify(rows[i].result_ids));
  if (differs) throw new Error(`Derived lexical index ranks ${differs.id} differently from the canonical scan.`);
}

const measure = rows => ({
  development: summarize(rows.filter(r => r.split === 'development'), { isLeak, wilsonIntervals: true }),
  holdout: summarize(rows.filter(r => r.split === 'holdout'), { isLeak, wilsonIntervals: true }),
  all: summarize(rows, { isLeak, wilsonIntervals: true }),
  by_category: Object.fromEntries([...CATEGORIES.map(([c]) => c), 'no_answer'].map(c => [c, summarize(rows.filter(r => r.category === c), { isLeak })])),
});

const envs = [];
try {
  for (const m of models) envs.push(await build(m.fixture, corpus));
  const development = corpus.queries.filter(q => q.split === 'development'), configs = [];
  // Thresholds are chosen on development questions only; holdout questions are never used for a choice.
  for (const [i, m] of models.entries()) {
    m.calibration = [];
    for (const threshold of GRID) m.calibration.push({ threshold, development: summarize(await run(envs[i], { mode: 'semantic', exactLookup: false, minSimilarity: threshold, queries: development }), { isLeak }) });
    m.threshold = chooseThreshold(m.calibration);
  }
  const base = envs[0];
  configs.push({ key: 'exact', label: 'Exact ID only', options: { mode: 'exact' } });
  configs.push({ key: 'bm25', label: 'BM25 only', options: { mode: 'lexical', exactLookup: false } });
  for (const [i, m] of models.entries()) configs.push({ key: `embeddings:${m.label}`, label: `Embeddings only (${m.label})`, env: envs[i], options: { mode: 'semantic', exactLookup: false, minSimilarity: m.threshold } });
  for (const [i, m] of models.entries()) configs.push({ key: `hybrid:${m.label}`, label: `Hybrid: exact + BM25 + ${m.label}`, env: envs[i], options: { mode: 'hybrid', minSimilarity: m.threshold } });
  configs.push({ key: 'hybrid:embeddings-unavailable', label: 'Hybrid, embeddings unavailable (fallback)', options: { mode: 'hybrid', minSimilarity: models[0].threshold }, offline: true });
  configs.push({ key: 'local-default', label: 'Local default: exact + BM25 + partial words', options: { mode: 'lexical', exactLookup: true, partialFallback: true } });
  for (const c of configs) {
    const env = c.env ?? base;
    env.search.state.failAI = !!c.offline;
    c.rows = await run(env, { ...c.options, queries: corpus.queries });
    if (c.options.mode !== 'semantic' && !c.offline) await sameWithDerivedIndex(env, c.options, c.rows);
    env.search.state.failAI = false;
    // A fallback is only acceptable when it is explicit: every non-ID answer must say it is lexical and degraded.
    if (c.offline && c.rows.some(r => r.method !== 'exact' && !(r.method === 'lexical' && r.degraded))) throw new Error('Silent fallback.');
  }

  const hybrid = configs.find(c => c.key === 'hybrid:BGE-M3');
  const baselines = configs.filter(c => ['embeddings:BGE-M3', 'bm25'].includes(c.key));
  const report = {
    format: 'shared-memory-retrieval-eval-results-v1',
    generated_by: 'npm run eval -- --write',
    scope: { fictional_corpus: true, labels_frozen_before_first_run: true, live_inference: false, network: false, timings_measured: false,
      limits: 'Small, hand-written corpus. Same author for facts, questions and labels. Not an external benchmark; measures this code on this corpus only.' },
    corpus: { sha256: sha256(corpusBytes), facts: corpus.facts.length, never_returnable: corpus.excluded.length, queries: corpus.queries.length,
      development: development.length, holdout: corpus.queries.length - development.length },
    settings: { result_limit: LIMIT, threshold_grid: GRID, threshold_choice: 'development split only: max of (recall@3 + no-answer abstention rate) / 2, then MRR, then the higher threshold' },
    models: models.map(m => ({ label: m.label, model: m.fixture.model, revision: m.fixture.revision ?? null, dimensions: m.fixture.dimensions, vectors: `evals/retrieval/${m.file}`,
      selected_threshold: m.threshold, calibration: m.calibration })),
    rows: configs.map(c => ({ key: c.key, label: c.label, mode: c.options.mode, exact_lookup: c.options.mode === 'exact' || c.options.exactLookup !== false,
      ...(c.options.partialFallback && { partial_fallback: true }),
      embeddings_available: !c.offline, ...(c.options.minSimilarity !== undefined && { min_similarity: c.options.minSimilarity }), ...measure(c.rows) })),
    observed: Object.fromEntries(configs.map(c => [c.key, c.rows.map(r => ({ query: r.id, result_ids: r.result_ids, method: r.method, ...(r.degraded && { degraded: true }), ...(r.match && { match: r.match }) }))])),
    paired_comparisons: hybrid ? baselines.map(baseline => ({
      hybrid: hybrid.key, baseline: baseline.key, differences: pairedDifferences(hybrid.rows, baseline.rows),
    })) : [],
  };
  const json = JSON.stringify(report, (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v, 2) + '\n';
  const table = markdown(report);
  if (flags[0] === '--json') process.stdout.write(json);
  else if (flags[0] === '--write') {
    await writeFile(new URL('results.json', here), json);
    syncExperiment(true);
    const v3Local = await syncLocalDefault(true);
    for (const [name, lang] of READMES) {
      let text = replaceBlock(await readFile(new URL(name, root), 'utf8'), table, name, START, END);
      text = replaceBlock(text, localDefaultMarkdown(report, v3Local, lang), name, LOCAL_START, LOCAL_END);
      await writeFile(new URL(name, root), text);
    }
    console.log(table + `\nWrote evals/retrieval/results.json, evals/retrieval/v3/local-default.json and ${READMES.map(([n]) => n).join(', ')}.`);
  } else if (flags[0] === '--check') {
    syncExperiment(false);
    const v3Local = await syncLocalDefault(false);
    const stale = [];
    if (await readFile(new URL('results.json', here), 'utf8').catch(() => '') !== json) stale.push('evals/retrieval/results.json');
    for (const [name, lang] of READMES) {
      const text = await readFile(new URL(name, root), 'utf8');
      if (replaceBlock(text, table, name, START, END) !== text || replaceBlock(text, localDefaultMarkdown(report, v3Local, lang), name, LOCAL_START, LOCAL_END) !== text) stale.push(name);
    }
    if (stale.length) { console.error(`Out of date: ${stale.join(', ')}. Run npm run eval -- --write and review the diff.`); process.exitCode = 1; }
    else console.log(JSON.stringify({ eval_results: 'match', local_default_v3: 'match', readme_tables: 'match', rows: report.rows.length, queries: corpus.queries.length }));
  } else console.log(table);
} finally { for (const env of envs) env.db.close(); }

function markdown(report) {
  const f = v => v === null ? '–' : v.toFixed(2);
  const interval = ci => ci === null ? '–' : `${f(ci.lower)}–${f(ci.upper)}`;
  const holdout = report.rows[0].holdout, all = report.rows[0].all, count = c => report.rows[0].by_category[c].queries;
  const pct = v => `${Math.round(v * 100)}%`, row = key => report.rows.find(r => r.key === key).holdout;
  const leaked = report.rows.reduce((n, r) => n + r.all.leaked, 0);
  const lines = [
    ...report.models.map(m => `**On the ${holdout.answerable} answerable holdout questions, hybrid search (exact + BM25 + ${m.label}) puts the relevant fact in the top 3 for ${pct(row(`hybrid:${m.label}`).recall_at_3)} of them, ` +
      `against ${pct(row('bm25').recall_at_3)} for BM25 alone and ${pct(row(`embeddings:${m.label}`).recall_at_3)} for ${m.label} embeddings alone.**`),
    leaked ? `${leaked} results across all modes were facts that must never be returned.` : 'No mode ever returned a deleted, expired, future, foreign-owner or obsolete fact.',
    '',
    `Holdout questions: ${holdout.queries} (${holdout.answerable} with an answer, ${holdout.unanswerable} without). Similarity thresholds were chosen on the ${report.corpus.development} development questions only.`,
    '',
    '| Mode | Recall@1 | Recall@3 | Recall@3 Wilson 95% CI | MRR@5 | No-answer abstention | Abstention Wilson 95% CI | Leaked |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.rows.map(r => {
      const s = r.holdout;
      return `| ${r.label} | ${f(s.recall_at_1)} | ${f(s.recall_at_3)} | ${interval(s.recall_at_3_wilson_95)} | ${f(s.mrr)} | ${s.abstained}/${s.unanswerable} | ${interval(s.abstention_wilson_95)} | ${s.leaked} |`;
    }),
    '',
    'The Wilson intervals use one trial per question. Recall@3 uses the answerable questions, each with one labelled fact. Abstention uses the questions without an answer. The intervals reflect sampling uncertainty under a binomial model for these question sets.',
    '',
    `Recall@3 by question type, all ${all.queries} questions (development + holdout):`,
    '',
    `| Mode | ${CATEGORIES.map(([c, name]) => `${name} (${count(c)})`).join(' | ')} | No answer, abstained (${count('no_answer')}) |`,
    `| --- | ${CATEGORIES.map(() => '---:').join(' | ')} | ---: |`,
    ...report.rows.map(r => `| ${r.label} | ${CATEGORIES.map(([c]) => f(r.by_category[c].recall_at_3)).join(' | ')} | ${r.by_category.no_answer.abstained}/${r.by_category.no_answer.unanswerable} |`),
    ...pairedMarkdown(report),
    '',
    `${report.models.map(m => `${m.label}: \`${m.model}\`, ${m.dimensions} dimensions, similarity threshold ${m.selected_threshold.toFixed(2)}`).join('; ')}. ` +
    `${report.corpus.facts} current facts plus ${report.corpus.never_returnable} that must never be returned (deleted, future, expired, another owner); ` +
    `"Leaked" counts any of those, or an obsolete version, in the results. Up to ${report.settings.result_limit} results per question.`,
  ];
  return lines.join('\n');
}

function pairedMarkdown(report) {
  if (!report.paired_comparisons.length) return [];
  const labels = new Map(report.rows.map(r => [r.key, r.label]));
  const rows = report.paired_comparisons.flatMap(({ baseline, differences }) =>
    ['holdout', 'development'].flatMap(split => PAIRED_METRICS.map(([metric, title]) => {
      const paired = differences.filter(d => d.split === split && d.metric === metric);
      const wins = winner => paired.filter(d => d.winner === winner).map(d => `\`${d.query}\``).join(', ') || '–';
      return `| ${labels.get(baseline)} | ${split} | ${title} | ${wins('hybrid')} | ${wins('baseline')} |`;
    })));
  return [
    '',
    '### Paired results for hybrid with BGE-M3',
    '',
    'Each cell lists the IDs where that mode scored higher on the same question. Recall and reciprocal rank apply to answerable questions. Abstention wins go to the mode that returned zero results on a no-answer question. Ties are omitted.',
    '',
    '| Baseline | Split | Metric | Hybrid wins | Baseline wins |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
  ];
}

function localDefaultMarkdown(report, v3Local, lang) {
  const row = key => report.rows.find(r => r.key === key).holdout;
  const v2Local = row('local-default'), v2NoFallback = row('hybrid:embeddings-unavailable'), v2Bm25 = row('bm25');
  const v3Default = v3Local.summary['local-default'], v3Control = v3Local.summary.control;
  const builtin = JSON.parse(readFileSync(new URL('v3/local-builtin.json', here), 'utf8')).summary;
  const builtin2 = builtin['v2-holdout'].recall_at_3, builtin3 = builtin['holdout-v3'].recall_at_3;
  const dec = (v, n) => lang === 'it' ? v.toFixed(n).replace('.', ',') : v.toFixed(n);
  if (lang === 'it') {
    return `**Da leggere prima:** la configurazione locale predefinita usa ricerca per ID esatto, BM25 e ripiego sulle parole parziali (senza embedding). Sul primo holdout di ${v2Local.answerable} domande, il recall@3 è **${dec(v2Local.recall_at_3, 2)}** con **${v2Local.abstained}/${v2Local.unanswerable}** astensioni sulle domande senza risposta (senza ripiego: **${dec(v2NoFallback.recall_at_3, 2)}** e **${v2NoFallback.abstained}/${v2NoFallback.unanswerable}**; solo BM25: **${dec(v2Bm25.recall_at_3, 2)}** e **${v2Bm25.abstained}/${v2Bm25.unanswerable}**). Sull’holdout v3, il recall@3 è **${dec(v3Default.recall_at_3, 3)}** con **${v3Default.abstained}/${v3Default.unanswerable}** astensioni (senza ripiego: **${dec(v3Control.recall_at_3, 3)}** e **${v3Control.abstained}/${v3Control.unanswerable}**). Il ripiego trova più risultati, ma restituisce quasi sempre qualcosa: i risultati indicati come parziali possono essere estranei alla domanda. Con il [modello integrato](docs/retrieval-evaluation.md#local-search-with-the-built-in-model), opzionale, il recall@3 è **${dec(builtin2, 2)}** sul primo holdout e **${dec(builtin3, 3)}** sull’holdout v3; anche così si astiene di rado. I valori più alti nelle tabelle qui sotto sono della ricerca ibrida con BGE-M3.`;
  }
  return `**Read this first:** the default local setup runs exact ID lookup, BM25 and a partial-word fallback (no embeddings). On the ${v2Local.answerable}-question v2 holdout, recall@3 is **${dec(v2Local.recall_at_3, 2)}** with **${v2Local.abstained}/${v2Local.unanswerable}** no-answer abstentions (without the fallback: **${dec(v2NoFallback.recall_at_3, 2)}** and **${v2NoFallback.abstained}/${v2NoFallback.unanswerable}**; BM25 alone: **${dec(v2Bm25.recall_at_3, 2)}** and **${v2Bm25.abstained}/${v2Bm25.unanswerable}**). On holdout v3, recall@3 is **${dec(v3Default.recall_at_3, 3)}** with **${v3Default.abstained}/${v3Default.unanswerable}** abstentions (without the fallback: **${dec(v3Control.recall_at_3, 3)}** and **${v3Control.abstained}/${v3Control.unanswerable}**). The fallback finds more, but it almost always returns something, so results marked partial can be unrelated. With the optional [built-in model](docs/retrieval-evaluation.md#local-search-with-the-built-in-model), recall@3 is **${dec(builtin2, 2)}** on the v2 holdout and **${dec(builtin3, 3)}** on holdout v3; it still rarely abstains. The highest figures in the tables below are for hybrid search with BGE-M3.`;
}

function replaceBlock(text, table, name, startMarker = START, endMarker = END) {
  const start = text.indexOf(startMarker), end = text.indexOf(endMarker);
  if (start < 0 || end < start) throw new Error(`${name} needs ${startMarker} and ${endMarker} markers.`);
  return `${text.slice(0, start + startMarker.length)}\n${table}\n${text.slice(end)}`;
}

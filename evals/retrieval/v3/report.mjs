import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { summarize, pairedDifferences, recallAt, wilsonScore } from '../metrics.mjs';
import { fresh, original, extra, inputHashes } from './prepare.mjs';

const file = name => new URL(name, import.meta.url);
const read = name => JSON.parse(readFileSync(file(name)));
export const keys = ['exact','bm25','embeddings:BGE-M3','embeddings:MiniLM-L12','hybrid:BGE-M3','hybrid:MiniLM-L12','hybrid:embeddings-unavailable'];
const names = ['Exact ID','BM25','BGE-M3','MiniLM','Hybrid BGE-M3','Hybrid MiniLM','Fallback'];
const comparisons = ['embeddings:BGE-M3', 'bm25'];
const fixed = x => x.toFixed(3);
const ci = interval => [interval.lower, interval.upper].map(fixed).join('–');

export function measure(rows, versions) {
  const s = summarize(rows, { isLeak: r => versions.get(r.id) !== r.version, wilsonIntervals: true });
  const pos = rows.filter(r => r.relevant.length);
  if (!s.recall_at_3_wilson_95 && pos.length) {
    // With one or two labels, macro recall is (P(any found) + P(all found)) / 2.
    // Two 97.5% Wilson intervals give a conservative, approximate joint 95% band.
    assert(pos.every(r => r.relevant.length <= 2));
    const recall = pos.map(r => recallAt(r.result_ids, r.relevant, 3));
    const intervals = [recall.filter(x => x > 0), recall.filter(x => x === 1)]
      .map(hits => wilsonScore(hits.length, pos.length, 2.241402727604947));
    s.recall_at_3_joint_wilson_95 = Object.fromEntries(['lower','upper'].map(bound =>
      [bound, (intervals[0][bound] + intervals[1][bound]) / 2]));
  }
  return s;
}

export function extendedReport() {
  const records = read('./observations.json'), report = {};
  assert.deepEqual(records.inputs, inputHashes());
  for (const [condition, corpus, count] of [['legacy545', original, 500], ['v3base', fresh, 0], ['v3scale', fresh, 500]]) {
    const versions = new Map([...corpus.facts, ...extra.slice(0, count)].map(f => [f.id, 1 + (f.history?.length ?? 0)]));
    const group = records[condition];
    report[condition] = { facts: versions.size, modes: {}, paired: {} };
    for (const key of keys) {
      const rows = group[key];
      assert.deepEqual(rows.map(r => [r.id, r.relevant, r.split, r.category]), corpus.queries.map(q => [q.id, q.relevant, q.split, q.category]));
      for (const row of rows) assert.deepEqual(row.result_ids, row.results.map(r => r.id));
      const split = name => rows.filter(r => r.split === name);
      report[condition].modes[key] = { all: measure(rows, versions),
        ...Object.fromEntries([...new Set(rows.map(r => r.split))].map(s => [s, measure(split(s), versions)])) };
    }
    for (const baseline of comparisons) report[condition].paired[baseline] = pairedDifferences(group['hybrid:BGE-M3'], group[baseline]);
  }
  return report;
}

export function experimentMarkdown(report, historical) {
  const summary = report.v3base.modes;
  const lines = [
    '## Holdout v3', '',
    'The approved holdout has 180 questions on 150 new fictional facts. Of the 128 answerable questions, 12 require two facts. The 52 without an answer include 33 topical near misses. One assistant authored the set, including the final 40 questions reviewed by the owner. The labels were frozen before retrieval. Both models kept their published development thresholds (BGE-M3 0.50, MiniLM 0.45).', '',
    '| Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Leaked |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...keys.map((key,i) => {
      const s = summary[key].all;
      return `| ${names[i]} | ${fixed(s.recall_at_1)} | ${fixed(s.recall_at_3)} | ${ci(s.recall_at_3_joint_wilson_95)} | ${fixed(s.mrr)} | ${s.abstained}/${s.unanswerable} | ${ci(s.abstention_wilson_95)} | ${s.leaked} |`;
    }), '',
    'Each answerable question contributes equally. Finding one of two required facts earns half credit. For these labels, mean recall equals the average of the shares of questions with any and all required facts retrieved. The recall interval averages the endpoints of two 97.5% Wilson intervals for those shares (Bonferroni, approximate joint 95% coverage). Abstention uses an ordinary two-sided Wilson interval. The interpretation assumes independent questions, a limitation for hand-written prompts on related topics.', '',
    '### Paired results on the 150 facts', '',
    '| Baseline | Metric | Hybrid BGE-M3 wins | Baseline wins |',
    '| --- | --- | --- | --- |',
  ];
  for (const baseline of comparisons) {
    for (const [metric, label] of [['recall_at_1','Recall@1'],['recall_at_3','Recall@3'],['mrr','Reciprocal rank'],['abstention','Abstention']]) {
      const list = report.v3base.paired[baseline].filter(d => d.metric === metric);
      const wins = winner => list.filter(d => d.winner === winner).map(d => d.query).join(', ') || '–';
      lines.push(`| ${names[keys.indexOf(baseline)]} | ${label} | ${wins('hybrid')} | ${wins('baseline')} |`);
    }
  }
  lines.push('', '### Scale test with 500 synthetic distractors', '',
    'Each cell shows macro recall@3 and abstentions on no-answer questions. Each pair of columns uses exactly the same questions. The original published holdout has 27 questions. The all-54 comparison also includes the development split.', '',
    '| Mode | Original holdout, 45 | Original holdout, 545 | Original all, 45 | Original all, 545 | v3, 150 | v3, 650 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  const cell = s => `${fixed(s.recall_at_3)} · ${s.abstained}/${s.unanswerable}`;
  keys.forEach((key,i) => {
    const before = historical.rows.find(r => r.key === key), after = report.legacy545.modes[key];
    lines.push(`| ${names[i]} | ${[before.holdout, after.holdout, before.all, after.all, summary[key].all, report.v3scale.modes[key].all].map(cell).join(' | ')} |`);
  });
  lines.push('', 'The scale harness combines canonical reads across local SQLite shards of at most 180 facts and uses one global BM25 ranking and one global vector index per model. The same search code produced identical ranked IDs, methods and fallback flags for all 54 original questions in all seven modes when split into 15-fact shards. The service itself supports 200 live IDs per collection. Synthetic distractors repeat ten operational themes at 50 fictional sites. Authorship, topic repetition and simulated infrastructure limit generalization. Cloud capacity, latency, cost and answer generation remain unmeasured.', '',
    'Repository sources: [Full statistics and paired scores](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/statistics.json) · [Per-question rankings](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/observations.json) · [Distractor review](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/distractor-review.md) · [Reproduction](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/README.md)');
  return lines.join('\n');
}

export function syncExperiment(write) {
  const report = extendedReport();
  const markdown = experimentMarkdown(report, read('../results.json'));
  function sync(path, content) {
    if (write) writeFileSync(file(path), content);
    else assert.equal(readFileSync(file(path),'utf8') === content, true, 'Stale '+path);
  }
  sync('./statistics.json', JSON.stringify(report, null, 2)+'\n');
  for (const doc of ['README.md','README.it.md']) {
    const path = '../../../'+doc;
    const source = readFileSync(file(path),'utf8');
    const block = /<!-- holdout-v3:start -->[\s\S]*?<!-- holdout-v3:end -->/;
    assert(block.test(source));
    sync(path, source.replace(block, () => '<!-- holdout-v3:start -->\n'+markdown+'\n<!-- holdout-v3:end -->'));
  }
}

/** Offline experiments on the approved labels. Refuses to overwrite recorded observations. */
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { localSearch } from '../../../test/memory/testkit.mjs';
import { build, run } from '../harness.mjs';
import { fresh, original, extra, embeddingInput, inputHashes } from './prepare.mjs';
import { keys as originalKeys } from './report.mjs';

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url)));
const digest = value => createHash('sha256').update(value).digest('hex');
const published = read('../results.json');
const models = new Map();
for (const [label, file, threshold] of [['BGE-M3', 'bge-m3', 0.50], ['MiniLM-L12', 'minilm', 0.45]]) {
  const prior = read(`../vectors.${file}.json`);
  const added = read(`./${file}.json`);
  assert.equal(added.corpus_sha256, digest(embeddingInput));
  assert.equal(added.model, prior.model);
  assert.equal(added.dimensions, prior.dimensions);
  assert.equal(published.models.find(m => m.label === label).selected_threshold, threshold);
  const vectors = { ...prior.vectors, ...added.vectors };
  for (const [text, vector] of Object.entries(prior.vectors)) {
    assert.deepEqual(vectors[text], vector, 'Original vector changed');
  }
  for (const text of [...original.facts, ...original.excluded, ...fresh.facts, ...extra].flatMap(f => [...f.history ?? [], f.content])
    .concat([...original.queries, ...fresh.queries].map(q => q.query))) {
    const vector = vectors[text];
    assert(vector?.length === prior.dimensions && vector.every(Number.isFinite) && vector.some(x => x !== 0), 'Invalid fixture vector');
  }
  models.set(label, { fixture: { ...added, vectors }, threshold });
}

// Each shard owns disjoint fact IDs and fits the service's 200-ID limit. Only reads fan out.
// All visible rows enter ONE BM25 calculation. All vectors enter ONE cosine top-50 query.
function unionReader(shards) {
  return { prepare(sql) {
    assert.match(sql, /^SELECT /i);
    return { bind(...args) {
      const statements = shards.map(db => db.prepare(sql).bind(...args));
      return {
        async all() {
          const pages = await Promise.all(statements.map(s => s.all()));
          return { results: pages.flatMap(p => p.results) };
        },
        async first() {
          const rows = (await Promise.all(statements.map(s => s.first()))).filter(Boolean);
          if (/^SELECT COUNT\(\*\) n FROM/.test(sql)) return { n: rows.reduce((n, r) => n + r.n, 0) };
          assert(rows.length <= 1, 'Duplicate ID across shards');
          return rows[0] ?? null;
        },
      };
    } };
  } };
}

async function observe(corpus, distractorCount, shardSize = 180) {
  const rows = {};
  const facts = [...corpus.facts, ...extra.slice(0, distractorCount), ...corpus.excluded];
  assert.equal(new Set(facts.map(f => f.id)).size, facts.length);
  for (const [label, { fixture, threshold }] of models) {
    const search = localSearch(fixture), shards = [];
    try {
      for (let i = 0; i < facts.length; i += shardSize) {
        const part = await build(fixture, { facts: facts.slice(i, i + shardSize), excluded: [] }, search);
        shards.push(part.db);
      }
      const db = shards.length === 1 ? shards[0] : unionReader(shards);
      const env = { db, search };
      const visible = (await db.prepare('SELECT id FROM memory_facts WHERE owner_id=? AND deleted=0').bind('owner-demo').all()).results;
      // The old corpus also contains two non-deleted but time-ineligible heads.
      assert.equal(visible.length, facts.filter(f => !['foreign_owner', 'deleted'].includes(f.state)).length);
      for (const config of published.rows.filter(r => originalKeys.includes(r.key))) {
        if (/:(?:BGE-M3|MiniLM-L12)$/.test(config.key) && !config.key.endsWith(':'+label)) continue;
        if (Object.hasOwn(rows, config.key)) continue;
        search.state.failAI = !config.embeddings_available;
        const observed = await run(env, { mode: config.mode, exactLookup: config.exact_lookup, minSimilarity: threshold, queries: corpus.queries });
        for (const r of observed) {
          if (search.state.failAI && r.method !== 'exact') assert(r.degraded && r.method === 'lexical');
          if (!search.state.failAI) assert(!r.degraded);
        }
        rows[config.key] = observed;
      }
    } finally { for (const db of shards) db.close(); }
  }
  return rows;
}

const output = new URL('./observations.json', import.meta.url);
assert(!existsSync(output), 'Frozen observations already exist.');
// Preflight only the published set, deliberately split across small shards. Require full rank parity.
const control = await observe(original, 0, 15);
for (const [key, rows] of Object.entries(control)) {
  assert.deepEqual(rows.map(r => [r.id, r.result_ids, r.method, r.degraded]),
    published.observed[key].map(r => [r.query, r.result_ids, r.method, r.degraded ?? false]));
}
const experiments = { inputs: inputHashes() };
for (const [key, corpus, count] of [['legacy545', original, 500], ['v3base', fresh, 0], ['v3scale', fresh, 500]]) {
  experiments[key] = await observe(corpus, count);
}
writeFileSync(output, JSON.stringify(experiments) + '\n', { flag: 'wx' });

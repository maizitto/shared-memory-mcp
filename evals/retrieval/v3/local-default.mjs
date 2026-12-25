/**
 * Holdout v3 measurement for the default local search (lexical + exact IDs + partialFallback: true)
 * and the same search without partialFallback as a control. Offline, deterministic, no embeddings.
 *
 *   node --experimental-sqlite evals/retrieval/v3/local-default.mjs --write
 *   node --experimental-sqlite evals/retrieval/v3/local-default.mjs --check
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { build, run } from '../harness.mjs';
import { measure } from './report.mjs';

const file = name => new URL(name, import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// build() runs the vector index job for every fact; lexical search never reads vectors,
// so a constant 1-element vector avoids loading or requiring embedding fixtures.
const lexicalOnlySearch = {
  state: { failAI: false },
  embedding: {
    fingerprint: 'unused-lexical-only',
    embed: async () => [1],
    embedMany: async texts => texts.map(() => [1]),
  },
  vectors: {
    upsert: async () => {},
    deleteByIds: async () => {},
    query: async () => ({ matches: [] }),
  },
};

const round = (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v;

function stripForRecord(rows) {
  return rows.map(r => ({
    id: r.id,
    split: r.split,
    category: r.category,
    relevant: r.relevant,
    method: r.method,
    ...(r.match && { match: r.match }),
    result_ids: r.result_ids,
    results: r.results,
  }));
}

function summarizeWithPartial(rows, versions) {
  const s = measure(rows, versions);
  const partialRows = rows.filter(r => r.match === 'partial');
  s.partial_matches = partialRows.length;
  s.partial_matches_answerable = partialRows.filter(r => r.relevant.length).length;
  s.partial_matches_unanswerable = partialRows.filter(r => !r.relevant.length).length;
  return s;
}

export async function evaluateLocalDefault() {
  const corpusBytes = readFileSync(file('../corpus-v3.json'));
  const holdoutBytes = readFileSync(file('../holdout-v3.json'));
  const observationsBytes = readFileSync(file('./observations.json'));
  const corpusV3 = JSON.parse(corpusBytes);
  const holdoutV3 = JSON.parse(holdoutBytes);
  const observations = JSON.parse(observationsBytes);

  const corpus = { ...corpusV3, queries: holdoutV3.queries };
  const versions = new Map(corpus.facts.map(f => [f.id, 1 + (f.history?.length ?? 0)]));
  const env = await build(null, corpus, lexicalOnlySearch);
  try {
    const controlRows = await run(env, { mode: 'lexical', exactLookup: true, partialFallback: false, queries: corpus.queries });
    const localRows = await run(env, { mode: 'lexical', exactLookup: true, partialFallback: true, queries: corpus.queries });

    // The control uses exact IDs + BM25 with no partial fallback, which must match
    // the published v3 "Fallback" row (`hybrid:embeddings-unavailable`) question for question.
    const publishedFallback = observations.v3base['hybrid:embeddings-unavailable'];
    assert.deepEqual(
      controlRows.map(r => [r.id, r.result_ids]),
      publishedFallback.map(r => [r.id, r.result_ids]),
      'Control without partialFallback differs from published v3 hybrid:embeddings-unavailable per-question IDs.',
    );

    const controlSummary = summarizeWithPartial(controlRows, versions);
    const localSummary = summarizeWithPartial(localRows, versions);
    assert.equal(Math.round(controlSummary.recall_at_3 * 1e3) / 1e3, 0.215, 'Control recall@3 must reproduce published v3 BM25/Fallback 0.215.');
    assert.equal(controlSummary.abstained, 44, 'Control abstention must reproduce published v3 BM25/Fallback 44/52.');

    return {
      format: 'shared-memory-local-default-v3-v1',
      generated_by: 'npm run eval -- --write',
      scope: {
        fictional_corpus: true,
        labels_frozen_before_first_run: true,
        live_inference: false,
        network: false,
        embeddings_used: false,
        notes: 'Runs lexical search with exact IDs on corpus-v3.json and holdout-v3.json. build() uses a constant vector because lexical search never reads vectors.',
      },
      inputs: {
        corpus_v3_sha256: sha256(corpusBytes),
        holdout_v3_sha256: sha256(holdoutBytes),
        observations_sha256: sha256(observationsBytes),
      },
      settings: { result_limit: 5, mode: 'lexical', exact_lookup: true },
      summary: {
        'local-default': localSummary,
        control: controlSummary,
      },
      control_matches_published_fallback: true,
      observed: {
        'local-default': stripForRecord(localRows),
        control: stripForRecord(controlRows),
      },
    };
  } finally {
    env.db.close();
  }
}

export async function syncLocalDefault(write) {
  const report = await evaluateLocalDefault();
  const content = JSON.stringify(report, round, 2) + '\n';
  const target = file('./local-default.json');
  if (write) {
    writeFileSync(target, content);
  } else {
    const existing = (() => { try { return readFileSync(target, 'utf8'); } catch { return ''; } })();
    assert.equal(existing, content, 'Stale evals/retrieval/v3/local-default.json. Run npm run eval -- --write.');
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = process.argv.slice(2);
  if (flags.length > 1 || flags.some(f => !['--write', '--check'].includes(f))) {
    throw new Error('Use --write or --check.');
  }
  const write = flags[0] === '--write';
  const report = flags.length ? await syncLocalDefault(write) : await evaluateLocalDefault();
  if (!flags.length) console.log(JSON.stringify(report.summary, round, 2));
  else console.log(JSON.stringify({ local_default_v3: write ? 'written' : 'match', local: report.summary['local-default'], control: report.summary.control }, round, 2));
}

/**
 * Local search with the built-in embedding model on the v2 corpus and holdout v3, through the MCP search_facts
 * tool with the settings `shared-memory embeddings on` leaves: hybrid, minimum similarity 0.35, partial words.
 *
 *   node --experimental-sqlite evals/retrieval/v3/local-builtin.mjs --write [--models-dir DIR]   runs the model
 *   node --experimental-sqlite evals/retrieval/v3/local-builtin.mjs --check                      offline, no model
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LocalDb } from '../../../local/db.mjs';
import { syncLocalEmbeddings } from '../../../local/ollama.mjs';
import { createLocalContext, assistantPrincipal, ownerPrincipal, handleLine } from '../../../local/runtime.mjs';
import { setEmbeddings, semanticMode, sharedProvider, closeSharedProviders } from '../../../local/embeddings/resolve.mjs';
import { MANIFEST, defaultModelsDir } from '../../../local/embeddings/manifest.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../../src/memory/ledger.mjs';
import { pairedDifferences } from '../metrics.mjs';
import { measure } from './report.mjs';

const root = new URL('../../../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
const json = path => JSON.parse(read(path));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const TARGET = 'evals/retrieval/v3/local-builtin.json';
const INPUTS = { corpus_v2_sha256: 'evals/retrieval/corpus.json', corpus_v3_sha256: 'evals/retrieval/corpus-v3.json', holdout_v3_sha256: 'evals/retrieval/holdout-v3.json' };
const LIMIT = 5, COLLECTION = 'shared', MIN_SIMILARITY = 0.35;
const DOCS = ['docs/local.md', 'README.md', 'README.it.md'];
const METRICS = ['recall_at_1', 'recall_at_3', 'mrr', 'abstention'];
const round = (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v;

/** The two question sets, their labels, and the recorded word-only default they are compared with. */
function sets() {
  const v2 = json(INPUTS.corpus_v2_sha256);
  const v3 = { ...json(INPUTS.corpus_v3_sha256), queries: json(INPUTS.holdout_v3_sha256).queries };
  const published = {
    v2: json('evals/retrieval/results.json').observed['local-default'].map(r => ({ id: r.query, result_ids: r.result_ids })),
    v3: json('evals/retrieval/v3/local-default.json').observed['local-default']
  };
  return Object.entries({ v2, v3 }).map(([name, corpus]) => ({
    name, corpus,
    versions: new Map(corpus.facts.map(f => [f.id, 1 + (f.history?.length ?? 0)])),
    words: corpus.queries.map((q, i) => {
      const row = published[name][i];
      assert.equal(row?.id, q.id, 'The recorded word-only results cover other questions.');
      return { id: q.id, split: q.split, relevant: q.relevant, result_ids: row.result_ids };
    })
  }));
}

/** Same facts, history and hidden states as harness.mjs, written by the local owner and assistant. */
async function build(corpus) {
  const db = await new LocalDb(':memory:').init();
  for (const fact of [...corpus.facts, ...corpus.excluded ?? []]) {
    const foreign = fact.state === 'foreign_owner' ? { owner_id: 'owner-other' } : {};
    const assistant = { ...assistantPrincipal(), ...foreign }, owner = { ...ownerPrincipal(), ...foreign };
    const commit = async (command, operation) => {
      const p = await proposeFact(db, assistant, command);
      await approveProposal(db, owner, { collection: COLLECTION, proposal_id: p.proposal_id, expected_digest: p.digest });
      await commitProposal(db, assistant, { collection: COLLECTION, proposal_id: p.proposal_id }, operation);
    };
    let version = 0;
    for (const content of [...fact.history ?? [], fact.content]) {
      await commit({ collection: COLLECTION, request_id: `${fact.id}-${version}`, fact_id: fact.id, operation: 'put', expected_version: version,
        content, source: 'fictional evaluation corpus', observed_at: '2020-01-01', valid_from: fact.state === 'future' ? '2999-01-01' : '2020-01-01',
        ...(fact.state === 'expired' && { expires_at: '2021-01-01' }) }, 'put');
      version++;
    }
    if (fact.state === 'deleted') await commit({ collection: COLLECTION, request_id: `${fact.id}-delete`, fact_id: fact.id, operation: 'delete', expected_version: version }, 'delete');
  }
  return db;
}

async function ask(context, queries, methods) {
  const rows = [];
  for (const q of queries) {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_facts', arguments: { collection: COLLECTION, query: q.query, limit: LIMIT } } });
    const data = JSON.parse(await handleLine(line, context)).result?.structuredContent;
    assert(Array.isArray(data?.candidates), `Search failed at ${q.id}.`);
    assert(!data.degraded && methods.includes(data.method), `Unexpected ${data.degraded ? 'degraded ' : ''}${data.method} result at ${q.id}.`);
    if (data.method === 'hybrid') assert.equal(data.semantic_min_similarity, MIN_SIMILARITY, `Unexpected threshold at ${q.id}.`);
    rows.push({ id: q.id, method: data.method, ...(data.match && { match: data.match }),
      result_ids: data.candidates.map(c => c.id), results: data.candidates.map(c => ({ id: c.id, version: c.version })) });
  }
  return rows;
}

async function observe(modelsDir) {
  const observed = {};
  try {
    for (const { name, corpus, words } of sets()) {
      const db = await build(corpus);
      try {
        const context = createLocalContext(db, { databasePath: ':memory:', compactTrust: true, modelsDir });
        // Control: with the setting off this path must give the recorded word-only results.
        const control = await ask(context, corpus.queries, ['lexical', 'exact']);
        assert.deepEqual(control.map(r => [r.id, r.result_ids]), words.map(r => [r.id, r.result_ids]), `Word-only control differs on ${name}.`);
        await setEmbeddings(db, true);
        assert.equal(semanticMode(db, { modelsDir }), 'builtin', `The model files are not in ${modelsDir}.`);
        const sync = await syncLocalEmbeddings(db, { embedding: sharedProvider(modelsDir) });
        assert.equal(sync.status, 'ok', `Indexing failed: ${sync.error_code}`);
        observed[name] = await ask(context, corpus.queries, ['hybrid', 'exact']);
      } finally { db.close(); }
    }
  } finally { await closeSharedProviders(); }
  return observed;
}

/** Everything derived from the stored result IDs and the committed labels. */
export function analyse(observed) {
  const summary = {}, paired = {};
  for (const { name, corpus, versions, words } of sets()) {
    const stored = observed[name] ?? [];
    assert.deepEqual(stored.map(r => r.id), corpus.queries.map(q => q.id), `Stored ${name} results cover other questions.`);
    const rows = stored.map((r, i) => {
      assert.deepEqual(r.result_ids, r.results.map(x => x.id), `Inconsistent stored result at ${r.id}.`);
      const { split, category, relevant } = corpus.queries[i];
      return { ...r, split, category, relevant };
    });
    for (const split of new Set(rows.map(r => r.split))) {
      const key = split === 'holdout-v3' ? split : `${name}-${split}`;
      const part = rows.filter(r => r.split === split), base = words.filter(r => r.split === split);
      const partial = part.filter(r => r.match === 'partial');
      summary[key] = { ...measure(part, versions), partial_matches: partial.length,
        partial_matches_answerable: partial.filter(r => r.relevant.length).length,
        partial_matches_unanswerable: partial.filter(r => !r.relevant.length).length };
      const differences = pairedDifferences(part, base);
      paired[key] = Object.fromEntries(METRICS.map(metric => {
        const count = winner => differences.filter(d => d.metric === metric && d.winner === winner).length;
        return [metric, { better: count('hybrid'), worse: count('baseline') }];
      }));
    }
  }
  return { summary, paired_with_word_only_default: paired };
}

/** The sentences that quote this comparison. `docs` maps each path in DOCS to its text. */
export function checkQuotedNumbers(docs, { summary }) {
  const after = summary['holdout-v3'];
  const before = json('evals/retrieval/v3/local-default.json').summary['local-default'];
  const n = after.queries, two = v => v.toFixed(2), comma = v => two(v).replace('.', ',');
  const quoted = {
    'docs/local.md': [
      `fictional corpus of ${n} questions`,
      `recall@3 rose from ${before.recall_at_3.toFixed(3)} (words only) to ${after.recall_at_3.toFixed(3)}`,
      `of ${after.unanswerable} questions that have no answer, ${after.abstained} returned nothing`
    ],
    'README.md': [`On our ${n} fictional test questions, recall in the top three results went from ${two(before.recall_at_3)} to ${two(after.recall_at_3)}.`],
    'README.it.md': [`Sulle nostre ${n} domande di prova, fittizie, il recall nei primi tre risultati è passato da ${comma(before.recall_at_3)} a ${comma(after.recall_at_3)}.`]
  };
  const flat = text => text.replace(/\s+/g, ' ');
  const missing = DOCS.flatMap(path => quoted[path].filter(sentence => !flat(docs[path]).includes(sentence)).map(sentence => `${path}: "${sentence}"`));
  assert.equal(missing.length, 0, `Quoted numbers differ from ${TARGET}. Expected\n${missing.join('\n')}`);
}

export const readDocs = () => Object.fromEntries(DOCS.map(path => [path, read(path).toString('utf8')]));
const inputs = () => Object.fromEntries(Object.entries(INPUTS).map(([key, path]) => [key, sha256(read(path))]));

export function checkReport(report = json(TARGET)) {
  assert.deepEqual(report.inputs, inputs(), 'A corpus changed since the model run. Run --write again.');
  assert.equal(report.model_fingerprint, MANIFEST.fingerprint, 'The model or runtime changed since the model run. Run --write again.');
  const { summary, paired_with_word_only_default } = analyse(report.observed);
  const fresh = JSON.parse(JSON.stringify({ summary, paired_with_word_only_default }, round));
  assert.deepEqual({ summary: report.summary, paired_with_word_only_default: report.paired_with_word_only_default }, fresh, 'Stored metrics do not follow from the stored results.');
  return { summary, paired_with_word_only_default };
}

async function write(modelsDir) {
  const observed = await observe(modelsDir);
  const report = {
    format: 'shared-memory-local-builtin-v1',
    generated_by: 'node --experimental-sqlite evals/retrieval/v3/local-builtin.mjs --write',
    scope: {
      fictional_corpus: true, live_inference: true, network: false, holdout_seen_before: true,
      notes: 'The built-in model ran locally. The holdout questions had been used in earlier measurements. Threshold 0.35 is the one already used for Ollama, not tuned on these questions.'
    },
    inputs: inputs(),
    model_fingerprint: MANIFEST.fingerprint,
    settings: { result_limit: LIMIT, mode: 'hybrid', min_similarity: MIN_SIMILARITY, partial_fallback: true, tool: 'search_facts' },
    word_only_control_matches_published: true,
    ...analyse(observed),
    observed
  };
  writeFileSync(new URL(TARGET, root), JSON.stringify(report, round, 1) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, option, value, ...rest] = process.argv.slice(2);
  const usage = 'Use --write [--models-dir DIR] or --check.';
  if (!['--write', '--check'].includes(flag) || rest.length || (option !== undefined && (flag !== '--write' || option !== '--models-dir' || !value))) throw new Error(usage);
  if (flag === '--write') await write(value ? resolve(value) : defaultModelsDir());
  const { summary, paired_with_word_only_default } = checkReportOnly(flag);
  console.log(JSON.stringify({ local_builtin: flag === '--write' ? 'written' : 'match', summary, paired_with_word_only_default }, round, 1));
}

/** --write prints what it stored even when a document still quotes old numbers; --check fails on that. */
function checkReportOnly(flag) {
  const result = checkReport();
  try { checkQuotedNumbers(readDocs(), result); }
  catch (error) {
    if (flag === '--check') throw error;
    console.error(error.message);
  }
  return result;
}

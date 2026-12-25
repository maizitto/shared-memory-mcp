/** Runs one question through the shipped local path: propose, owner approval and write, then MCP search_facts. */
import { LocalDb } from '../../local/db.mjs';
import { createLocalContext, assistantPrincipal, ownerPrincipal, handleLine } from '../../local/runtime.mjs';
import { proposeFact, approveAndWrite, setCollectionCapacity, currentRows, MAX_CONTENT, MAX_BATCH_APPROVALS, DEFAULT_CAPACITY } from '../../src/memory/ledger.mjs';
import { queryTerms, contentTerms, rankDocuments, queryDocument, lexicalRanks, partialRanks } from '../../src/memory/lexical.mjs';
import { buildCorpus, splitText, evaluateRetrieval, evaluateTurn2Session } from './lib.mjs';

const COLLECTION = 'shared';
/** Not a word: the source is indexed, so a real word would count toward every fact's matched words. */
export const SOURCE = 'zqsrc';
export const LIMIT = 10;
export const factId = n => `t${String(n).padStart(6, '0')}`;

/** One approved fact per piece of text. Takes text and dates only: no label can reach the database. */
export async function writeFacts(db, items) {
  const facts = [];
  items.forEach((item, index) => {
    for (const content of splitText(item.text, MAX_CONTENT)) facts.push({ id: factId(facts.length + 1), index, content, date: item.date });
  });
  const assistant = assistantPrincipal(), owner = ownerPrincipal();
  if (facts.length > DEFAULT_CAPACITY) await setCollectionCapacity(db, owner, { collection: COLLECTION, capacity: facts.length });
  for (let start = 0; start < facts.length; start += MAX_BATCH_APPROVALS) {
    const batch = [];
    for (const fact of facts.slice(start, start + MAX_BATCH_APPROVALS)) {
      const proposal = await proposeFact(db, assistant, {
        collection: COLLECTION, fact_id: fact.id, operation: 'put', expected_version: 0,
        content: fact.content, source: SOURCE, observed_at: fact.date, valid_from: fact.date
      });
      batch.push({ proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
    }
    const result = await approveAndWrite(db, owner, { collection: COLLECTION, items: batch });
    if (result.written.length !== batch.length) throw new Error('Not every approved fact was written');
  }
  const live = (await currentRows(db, LOCAL_OWNER_ID, COLLECTION)).length;
  if (live !== facts.length) throw new Error('Unexpected number of live facts');
  return new Map(facts.map(f => [f.id, f.index]));
}
const LOCAL_OWNER_ID = ownerPrincipal().owner_id;

/** What the word rules did, computed apart from the scored search. `correct` holds fact IDs of evidence items. */
async function diagnose(db, question, correct) {
  const payloads = new WeakMap();
  const payload = row => payloads.get(row) ?? payloads.set(row, JSON.parse(row.payload_json)).get(row);
  const rows = await currentRows(db, LOCAL_OWNER_ID, COLLECTION);
  const first = list => list.findIndex(hit => correct.has(hit.row.id)) + 1;
  const strict = lexicalRanks(rows, question, payload);
  const terms = queryTerms(question);
  const anyWord = terms.length ? rankDocuments(rows.map(row => queryDocument(row, terms, payload)), terms, 1) : [];
  const partial = partialRanks(rows, contentTerms(question), payload);
  return {
    strict_count: strict.length, strict_first: first(strict), any_word_first: first(anyWord),
    partial_count: partial.length, partial_first: first(partial)
  };
}

/**
 * One fresh in-memory database. `embedding` null is the default lexical setup; otherwise the local
 * runtime builds the hybrid setup from it. `inspect` sees the database before it closes.
 */
export async function evaluateQuestion(entry, { granularity = 'turn', embedding = null, diagnostics = !embedding, inspect } = {}) {
  if (queryTerms(entry.question).includes(SOURCE)) throw new Error('The source token appears in a question');
  const { items, corpusIds, correctDocs } = buildCorpus(entry, granularity);
  const db = await new LocalDb(':memory:').init();
  try {
    const itemOf = await writeFacts(db, items);
    const context = createLocalContext(db, { databasePath: ':memory:', compactTrust: true, ...(embedding && { embedding }) });
    let indexMs = 0;
    if (embedding) {
      const { syncLocalEmbeddings } = await import('../../local/ollama.mjs');
      const started = performance.now();
      const sync = await syncLocalEmbeddings(db, { embedding, collections: [COLLECTION] });
      if (sync.status !== 'ok') throw new Error(`Indexing failed: ${sync.error_code}`);
      indexMs = performance.now() - started;
    }
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_facts', arguments: { collection: COLLECTION, query: entry.question, limit: LIMIT } } });
    const started = performance.now();
    const response = JSON.parse(await handleLine(line, context));
    const searchMs = performance.now() - started;
    const data = response.result?.structuredContent;
    if (response.error || response.result?.isError || !Array.isArray(data?.candidates)) throw new Error(`Search failed: ${data?.error ?? response.error?.message ?? 'no candidates field'}`);
    // Hybrid silently falls back to words only; that must never be scored as the embedding configuration.
    const methods = embedding ? ['hybrid', 'exact'] : ['lexical'];
    if (data.degraded || !methods.includes(data.method)) throw new Error(`Unexpected search method: ${data.method}${data.degraded ? ' (degraded)' : ''}`);
    // Pieces of one turn or session count once, at the rank of the first.
    const ranking = [...new Set(data.candidates.map(c => {
      if (!itemOf.has(c.id)) throw new Error('Unknown fact returned');
      return itemOf.get(c.id);
    }))];
    const score = granularity === 'turn' ? evaluateTurn2Session : evaluateRetrieval;
    const at5 = score(ranking, correctDocs, corpusIds, 5), at10 = score(ranking, correctDocs, corpusIds, 10);
    const outcome = {
      question_id: entry.question_id, type: entry.question_type,
      any5: at5.recall_any, all5: at5.recall_all, ndcg5: at5.ndcg_any, any10: at10.recall_any,
      returned: data.candidates.length, partial: data.match === 'partial', facts: itemOf.size,
      search_ms: searchMs, ...(embedding && { index_ms: indexMs })
    };
    if (diagnostics) {
      const evidence = new Set(correctDocs);
      const correct = new Set([...itemOf].filter(([, index]) => evidence.has(corpusIds[index])).map(([id]) => id));
      outcome.words = await diagnose(db, entry.question, correct);
    }
    if (inspect) await inspect(db);
    return outcome;
  } finally { db.close(); }
}

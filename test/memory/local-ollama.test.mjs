/** Optional local semantic and hybrid search via Ollama over SQLite vectors. Fictional fixtures only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, assistantPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { clientConfig } from '../../local/config.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import {
  DEFAULT_OLLAMA_HOST,
  validateOllamaHost,
  ollamaEmbeddingProvider,
  sqliteVectorStore,
  syncLocalEmbeddings
} from '../../local/ollama.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const corpus = JSON.parse(await readFile(new URL('../../fixtures/memory-sharing/second-brain.json', import.meta.url), 'utf8'));
const fixtureVectors = JSON.parse(await readFile(new URL('../../fixtures/embeddings/second-brain.json', import.meta.url), 'utf8'));

function fakeOllamaFetch({ legacy = false, offline = false, malformed = false } = {}) {
  const calls = [];
  const lookup = text => {
    const vec = fixtureVectors.vectors[text];
    if (!vec) throw new Error(`No precomputed fixture vector for: ${text}`);
    return vec;
  };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect, signal: init.signal });
    if (offline) throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const endpoint = String(url);
    if (endpoint.endsWith('/api/tags')) return new Response('not found', { status: 404 });
    const body = JSON.parse(init.body);
    if (malformed) {
      return new Response(JSON.stringify({ embeddings: [[0, 0, 0]] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (endpoint.endsWith('/api/embed')) {
      if (legacy) return new Response('not found', { status: 404 });
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ embeddings: inputs.map(lookup) }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (endpoint.endsWith('/api/embeddings')) {
      return new Response(JSON.stringify({ embedding: lookup(body.prompt) }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

let dir, dbPath, db;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'local-ollama-'));
  dbPath = join(dir, 'memory.db');
  db = await openLocalDb(dbPath);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

async function callTool(context, name, args) {
  const out = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context);
  return JSON.parse(out).result.structuredContent;
}

test('validateOllamaHost enforces loopback unless allowRemote is explicit', () => {
  assert.equal(validateOllamaHost(), DEFAULT_OLLAMA_HOST);
  assert.equal(validateOllamaHost('http://localhost:11434/'), 'http://localhost:11434');
  assert.equal(validateOllamaHost('http://[::1]:11434'), 'http://[::1]:11434');
  assert.throws(() => validateOllamaHost('https://example.com:11434'), /loopback|remote/i);
  assert.throws(() => validateOllamaHost('ftp://127.0.0.1:11434'), /http/i);
  assert.throws(() => validateOllamaHost('http://user:pass@127.0.0.1:11434'), /credential/i);
  assert.equal(validateOllamaHost('https://ollama.internal.example/api', { allowRemote: true }), 'https://ollama.internal.example/api');
});

test('ollamaEmbeddingProvider supports /api/embed, 404 /api/embeddings fallback, and rejects bad vectors', async () => {
  const { fetchImpl, calls } = fakeOllamaFetch();
  const provider = ollamaEmbeddingProvider({ model: 'bge-m3', fetchImpl });
  assert.equal(provider.fingerprint, 'ollama:bge-m3');
  const first = await provider.embedMany([corpus.texts.preference, corpus.texts.distractor1]);
  assert.equal(first.length, 2);
  assert.equal(provider.dimensions, 384);
  assert.match(calls[0].url, /\/api\/embed$/);

  const legacyMock = fakeOllamaFetch({ legacy: true });
  const legacyProvider = ollamaEmbeddingProvider({ model: 'bge-m3', fetchImpl: legacyMock.fetchImpl });
  const single = await legacyProvider.embed(corpus.texts.paraphrase);
  assert.equal(single.length, 384);
  assert.ok(legacyMock.calls.some(c => c.url.endsWith('/api/embed')));
  assert.ok(legacyMock.calls.some(c => c.url.endsWith('/api/embeddings')));
  await legacyProvider.refreshModel();
  for (const call of legacyMock.calls) {
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }

  const badMock = fakeOllamaFetch({ malformed: true });
  const badProvider = ollamaEmbeddingProvider({ model: 'bge-m3', fetchImpl: badMock.fetchImpl });
  await assert.rejects(() => badProvider.embed(corpus.texts.paraphrase), /Invalid embedding response/i);
});

test('MCP hybrid search indexes approved facts into SQLite vectors and retrieves Italian paraphrases', async () => {
  await setFactDirect(db, { collection: 'shared', fact_id: 'pref.training', content: corpus.texts.preference, source: 'fictional' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'note.nebula', content: corpus.texts.distractor1, source: 'fictional' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'note.vega', content: corpus.texts.distractor2, source: 'fictional' });

  const { fetchImpl } = fakeOllamaFetch();
  const context = createLocalContext(db, { client: 'opencode', ollamaModel: 'bge-m3', fetchImpl });
  const res = await callTool(context, 'search_facts', { collection: 'shared', query: corpus.texts.paraphrase, limit: 3 });

  assert.equal(res.method, 'hybrid');
  assert.equal(res.degraded, false);
  assert.equal(res.pending_current_facts, 0);
  assert.equal(res.candidates[0].id, 'pref.training');
  assert.ok(res.candidates[0].retrieval.channels.includes('semantic'));

  const stored = (await db.prepare('SELECT fact_id, version, embedding_version FROM local_memory_vectors ORDER BY fact_id').all()).results;
  assert.equal(stored.length, 3);
  assert.ok(stored.every(r => r.embedding_version === 'ollama:bge-m3' && r.version === 1));
});

test('when Ollama is offline, search_facts degrades cleanly to lexical while get_fact and propose_fact still succeed', async () => {
  await setFactDirect(db, { collection: 'shared', fact_id: 'pref.training', content: corpus.texts.preference, source: 'fictional' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'note.nebula', content: corpus.texts.distractor1, source: 'fictional' });

  const { fetchImpl } = fakeOllamaFetch({ offline: true });
  const context = createLocalContext(db, { client: 'opencode', ollamaModel: 'bge-m3', fetchImpl });

  const searchRes = await callTool(context, 'search_facts', { collection: 'shared', query: corpus.texts.keyword, limit: 5 });
  assert.equal(searchRes.method, 'lexical');
  assert.equal(searchRes.degraded, true);
  assert.equal(searchRes.semantic_error, 'SEMANTIC_UNAVAILABLE');
  assert.equal(searchRes.candidates[0].id, 'pref.training');

  const exact = await callTool(context, 'get_fact', { collection: 'shared', id: 'pref.training' });
  assert.equal(exact.id, 'pref.training');

  const proposal = await callTool(context, 'propose_fact', {
    collection: 'shared',
    fact_id: 'pref.outage',
    operation: 'put',
    expected_version: 0,
    content: corpus.texts.outage,
    source: 'fictional'
  });
  assert.equal(proposal.status, 'pending');
});

test('updating a fact or purging it cleans stale vectors from local_memory_vectors', async () => {
  await setFactDirect(db, { collection: 'shared', fact_id: 'pref.training', content: corpus.texts.preference, source: 'fictional' });
  const { fetchImpl } = fakeOllamaFetch();
  const embedding = ollamaEmbeddingProvider({ model: 'bge-m3', fetchImpl });
  const vectors = sqliteVectorStore(db);

  const firstSync = await syncLocalEmbeddings(db, { embedding, vectors, collections: ['shared'] });
  assert.equal(firstSync.indexed, 1);

  await setFactDirect(db, { collection: 'shared', fact_id: 'pref.training', content: corpus.texts.corrected, source: 'fictional' });
  const secondSync = await syncLocalEmbeddings(db, { embedding, vectors, collections: ['shared'] });
  assert.equal(secondSync.indexed, 1);

  const v2Rows = (await db.prepare('SELECT fact_id, version FROM local_memory_vectors WHERE fact_id=?').bind('pref.training').all()).results.map(r => ({ ...r }));
  assert.deepEqual(v2Rows, [{ fact_id: 'pref.training', version: 2 }]);

  await purgeFact(db, { owner_id: 'local-owner', subject: 'owner', scopes: ['memory:purge'], collections: ['shared'] }, { collection: 'shared', fact_id: 'pref.training' });
  await syncLocalEmbeddings(db, { embedding, vectors, collections: ['shared'] });

  const afterPurge = (await db.prepare('SELECT COUNT(*) n FROM local_memory_vectors WHERE fact_id=?').bind('pref.training').first()).n;
  assert.equal(afterPurge, 0);
});

test('clientConfig and CLI reindex wire --ollama options cleanly', () => {
  const cfg = clientConfig('claude-code', {
    execPath: '/usr/local/bin/node',
    binPath: '/opt/sm/bin/shared-memory.mjs',
    database: '/tmp/example.db',
    ollama: 'bge-m3',
    ollamaHost: 'http://127.0.0.1:11434'
  });
  assert.match(cfg.text, /--ollama bge-m3/);
  assert.match(cfg.text, /--ollama-host http:\/\/127\.0\.0\.1:11434/);

  const missingModel = spawnSync(process.execPath, [CLI, 'reindex', '--db', dbPath], { encoding: 'utf8' });
  assert.equal(missingModel.status, 2);
  assert.match(missingModel.stderr, /--ollama/);
});

test('opening the file or starting a competing sync cannot take over an active lease', async () => {
  await setFactDirect(db, { fact_id: 'sample', content: corpus.texts.preference });
  const { fetchImpl } = fakeOllamaFetch();
  const lease = () => db.raw.prepare('SELECT state, lease_token FROM memory_index_jobs').get();
  let before, after, competing, status;
  const embedding = { fingerprint: 'ollama:test', embed: async text => {
    before = lease();
    status = spawnSync(process.execPath, [CLI, 'status', '--db', dbPath], { encoding: 'utf8' });
    const other = await openLocalDb(dbPath);
    try {
      competing = await syncLocalEmbeddings(other, {
        embedding: ollamaEmbeddingProvider({ model: 'test', fetchImpl }), force: true
      });
    } finally { other.close(); }
    after = lease();
    return fixtureVectors.vectors[text];
  } };
  const result = await syncLocalEmbeddings(db, { embedding });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(before.state, 'running');
  assert.deepEqual(after, before);
  assert.equal(competing.status, 'retry_pending');
  assert.equal(competing.error_code, 'INDEX_INCOMPLETE');
  assert.equal(result.status, 'ok');
  assert.equal(result.indexed, 1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM local_memory_vectors').get().n, 1);
  // During a forced rebuild the previous vector is present but is no proof
  // that this generation has finished.
  const rebuilt = await syncLocalEmbeddings(db, { embedding, force: true });
  assert.equal(competing.status, 'retry_pending');
  assert.equal(competing.error_code, 'INDEX_INCOMPLETE');
  assert.equal(rebuilt.status, 'ok');
  assert.equal(rebuilt.indexed, 1);
});

test('a lost lease cannot be reported as a successful reindex', async () => {
  await setFactDirect(db, { fact_id: 'sample', content: corpus.texts.preference });
  const embedding = { fingerprint: 'fixture', embed: async text => {
    db.raw.exec("UPDATE memory_index_jobs SET lease_token='other' WHERE state='running'");
    return fixtureVectors.vectors[text];
  } };
  const result = await syncLocalEmbeddings(db, { embedding });
  assert.equal(result.status, 'retry_pending');
  assert.equal(result.error_code, 'INDEX_LEASE_LOST');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM local_memory_vectors').get().n, 0);
});

test('lazy search indexes only the requested collection after validation and exact ID lookup', async () => {
  await setFactDirect(db, { fact_id: 'pref.training', content: corpus.texts.preference });
  await setFactDirect(db, { collection: 'aurora', fact_id: 'note', content: corpus.texts.distractor1 });
  const { fetchImpl, calls } = fakeOllamaFetch();
  const ctx = createLocalContext(db, { collections: ['shared', 'aurora'], ollamaModel: 'test', fetchImpl });
  const search = (collection, query) => callTool(ctx, 'search_facts', { collection, query });
  assert.equal((await search('forbidden', corpus.texts.paraphrase)).error, 'FORBIDDEN');
  assert.equal((await search('shared', '')).error, 'INVALID_QUERY');
  assert.equal((await search('shared', 'pref.training')).method, 'exact');
  assert.equal(calls.length, 0);
  assert.equal((await search('shared', corpus.texts.paraphrase)).method, 'hybrid');
  assert.deepEqual(calls.flatMap(c => c.body?.input ?? []), [corpus.texts.paraphrase, corpus.texts.preference]);
});

test('same tag with a different digest or dimension refreshes existing vectors in a running client', async () => {
  await setFactDirect(db, { fact_id: 'pref.training', content: corpus.texts.preference });
  let digest = 'revision-a', width = 384, writes = 0;
  const ctx = createLocalContext(db, { ollamaModel: 'test', fetchImpl: async (url, init) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'test:latest', digest }] });
    const { input } = JSON.parse(init.body);
    if (input.includes(corpus.texts.preference)) writes++;
    return Response.json({ embeddings: input.map(text => fixtureVectors.vectors[text].slice(0, width)) });
  } });
  const search = async () => {
    const result = await callTool(ctx, 'search_facts', { collection: 'shared', query: corpus.texts.paraphrase });
    assert.equal(result.method, 'hybrid');
    assert.equal(result.pending_current_facts, 0);
    assert.equal(result.candidates[0].id, 'pref.training');
    const row = db.raw.prepare('SELECT embedding_version, dimensions FROM local_memory_vectors').get();
    assert.equal(row.embedding_version, 'ollama:test@' + digest);
    assert.equal(row.dimensions, width);
  };
  await search();
  await search();
  assert.equal(writes, 1);
  digest = 'revision-b';
  await search();
  assert.equal(writes, 2);
  width = 320;
  await search();
  assert.equal(writes, 3);
});

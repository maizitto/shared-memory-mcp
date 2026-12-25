/** Failures found in review of the local embeddings. Fictional data, fake models, no network. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { createLocalKey, loadLocalSigner } from '../../local/keys.mjs';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { syncLocalEmbeddings, sqliteVectorStore } from '../../local/ollama.mjs';
import { embeddingsCommand } from '../../local/embeddings/command.mjs';
import { closeSharedProviders, disableEmbeddings, embeddingsEnabled, setEmbeddings, sharedProvider } from '../../local/embeddings/resolve.mjs';
import { builtinEmbeddingProvider } from '../../local/embeddings/provider.mjs';
import { deleteModelFiles, installModel, InstallError } from '../../local/embeddings/install.mjs';
import { MANIFEST, defaultModelsDir } from '../../local/embeddings/manifest.mjs';
import { createSignerSession } from '../../local/signer-session.mjs';
import { reindexBuiltin } from '../../local/studio/actions.mjs';
import { pages } from '../../local/studio/pages/index.mjs';
import { studio } from './studio-testkit.mjs';
import { fakeRelease, hollowModel } from './embeddings-testkit.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
let dir, dbPath, modelsDir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'embeddings-fixes-'));
  dbPath = join(dir, 'memory.db');
  modelsDir = defaultModelsDir({ SHARED_MEMORY_HOME: dir });
});
afterEach(async () => {
  await closeSharedProviders();
  await rm(dir, { recursive: true, force: true });
});

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const save = (db, fact_id, content, collection = 'shared', options = { unsigned: true }) =>
  setFactDirect(db, { collection, fact_id, content, source: 'fixture' }, owner, options);
const vector = [1, 0, 0, 0];
/** `during` runs inside each call; a text containing "poison" cannot be embedded. */
function fakeEmbedding({ during, fingerprint = 'builtin:fictional@1' } = {}) {
  const calls = [];
  const embedMany = async (texts, options = {}) => {
    calls.push({ texts, timeoutMs: options.timeoutMs });
    await during?.(texts);
    if (texts.some(text => text.includes('poison'))) throw new Error('cannot embed');
    return texts.map(() => vector);
  };
  return { fingerprint, dimensions: 4, calls, embedMany, embed: async (text, options) => (await embedMany([text], options))[0] };
}
const toolLine = (args, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_facts', arguments: args } });
const promptLine = args => JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'memory-context', arguments: args } });
const ask = async (context, line) => JSON.parse(await handleLine(line, context));
const found = response => response.result.structuredContent;
const count = (db, sql) => db.raw.prepare(sql).get().n;
const VECTORS = 'SELECT COUNT(*) AS n FROM local_memory_vectors';
const STAMPED = 'SELECT COUNT(*) AS n FROM memory_facts WHERE indexed_fingerprint IS NOT NULL';

async function signedRuntime() {
  const keysDir = join(dir, 'keys');
  const db = await openLocalDb(dbPath);
  const key = await createLocalKey(db, { keysDir, label: 'fictional key', principal: owner });
  const signer = await loadLocalSigner({ keysDir, keyId: key.key_id });
  db.close();
  const served = await openAnchorRuntime({ dbPath, keysDir, createDatabase: false });
  const write = (handle, id) => save(handle, id, `Fictional signed fact ${id}.`, 'shared', { signer, keysDir });
  return { ...served, keysDir, write };
}

for (const attestationMode of ['advisory', 'strict']) {
  test(`signed ${attestationMode} reads index first, and still refuse a fact changed during the read`, async () => {
    const { db, anchorVerifier, keysDir, write } = await signedRuntime();
    const other = await openLocalDb(dbPath);
    try {
      await setEmbeddings(db, true);
      const embedding = fakeEmbedding();
      const context = createLocalContext(db, { keysDir, attestationMode, anchorVerifier, embedding });
      const lines = [toolLine({ collection: 'shared', query: 'fictional' }), promptLine({ collection: 'shared', topic: 'fictional' })];

      for (const [n, line] of lines.entries()) {
        await write(db, `new.fact${n}`);
        const response = await ask(context, line);
        assert.equal(response.error, undefined, JSON.stringify(response.error));
        assert.equal(count(db, VECTORS), n + 1, 'the new fact was indexed by this request');
      }

      // A fact approved after the index step, while the read itself is running.
      const prepare = context.prepareSearch;
      for (const [name, handle] of [['same', db], ['other', other]]) for (const [n, line] of lines.entries()) {
        let changed = false;
        context.prepareSearch = async function (message) {
          const served = await prepare.call(this, message);
          const query = served.vectors.query;
          served.vectors.query = async (...args) => {
            await write(handle, `race.${name}${n}`);
            changed = true;
            return query(...args);
          };
          return served;
        };
        const refused = await ask(context, line);
        assert.ok(changed, 'the change happened during the read');
        assert.equal(refused.error?.message, 'TAMPERED_RECORD', `${name} handle, request ${n}`);
      }
    } finally { other.close(); db.close(); }
  });
}

test('the signed read with an Ollama model indexes first too', async () => {
  const { db, anchorVerifier, keysDir, write } = await signedRuntime();
  try {
    await write(db, 'new.fact');
    const fetchImpl = async (url, init) => String(url).endsWith('/api/tags')
      ? Response.json({ models: [{ name: 'fictional', digest: 'd1' }] })
      : Response.json({ embeddings: JSON.parse(init.body).input.map(() => vector) });
    const context = createLocalContext(db, { keysDir, anchorVerifier, ollamaModel: 'fictional', fetchImpl });
    const response = await ask(context, toolLine({ collection: 'shared', query: 'fictional' }));
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    assert.equal(found(response).method, 'hybrid');
    assert.equal(found(response).pending_current_facts, 0);
  } finally { db.close(); }
});

test('indexing before a read keeps to what the request may search, and embeds the query once', async () => {
  const db = await openLocalDb(dbPath);
  try {
    await save(db, 'team.meeting', 'The fictional team meets on Tuesday.');
    await save(db, 'aurora.note', 'A fictional aurora note.', 'aurora');
    const embedding = fakeEmbedding();
    const context = createLocalContext(db, { embedding, collections: ['shared', 'aurora'] });
    const narrow = createLocalContext(db, { embedding });
    for (const [where, line] of [
      [narrow, toolLine({ collection: 'aurora', query: 'aurora' })], // not granted
      [context, toolLine({ collection: 'shared', query: 'meeting', limit: 99 })],
      [context, toolLine({ collection: 'shared', query: 'meeting', surprise: true })],
      [context, toolLine({ collection: 'shared', query: 'team.meeting' })], // an exact ID needs no model
      [context, toolLine({ collection: 'shared', query: 'meeting', mode: 'lexical' })],
      [context, promptLine({ collection: 'shared', topic: 'meeting', budget: 'much' })],
      [context, JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'search_facts', arguments: { collection: 'shared', query: 'meeting' } } })]
    ]) await handleLine(line, where);
    assert.deepEqual([embedding.calls.length, count(db, VECTORS)], [0, 0]);
    await handleLine(toolLine({ collection: 'shared', query: 'when do they gather' }), context);
    assert.equal(embedding.calls.filter(call => call.texts[0] === 'when do they gather').length, 1);
    assert.equal(count(db, `${VECTORS} WHERE collection_id='aurora'`), 0, 'only the requested collection');
    assert.equal(count(db, VECTORS), 1);
  } finally { db.close(); }
});

test('off while a search or an index job is under way leaves nothing behind', async () => {
  const db = await openLocalDb(dbPath), other = await openLocalDb(dbPath);
  try {
    await save(db, 'one.fact', 'First fictional fact.');
    await save(db, 'two.fact', 'Second fictional fact.');
    for (const when of ['a fact', 'the query']) {
      await setEmbeddings(db, true);
      const embedding = fakeEmbedding({ fingerprint: MANIFEST.fingerprint,
        during: async texts => { if (texts[0].includes(when === 'a fact' ? 'fact' : 'gather')) await disableEmbeddings(other); } });
      const response = await ask(createLocalContext(db, { embedding }), toolLine({ collection: 'shared', query: 'gather' }));
      assert.equal(response.error, undefined);
      assert.equal(embeddingsEnabled(db), false);
      assert.deepEqual([count(db, VECTORS), count(db, STAMPED), count(db, "SELECT COUNT(*) AS n FROM memory_index_jobs WHERE state!='done'")], [0, 0, 0], when);
    }
    const item = { id: 'late', namespace: 'n', values: vector, metadata: { owner_id: 'local-owner', collection_id: 'shared', fact_id: 'one.fact', version: 1, embedding_version: MANIFEST.fingerprint } };
    await assert.rejects(sqliteVectorStore(db).upsert([item]), /EMBEDDINGS_OFF/);
    await setEmbeddings(db, true);
    const res = await syncLocalEmbeddings(db, { embedding: fakeEmbedding({ fingerprint: MANIFEST.fingerprint }) });
    assert.deepEqual([res.status, res.indexed], ['ok', 2], 'cancelled jobs are queued again');
  } finally { other.close(); db.close(); }
});

test('one fact that cannot be embedded holds back neither the others nor the semantic results', async () => {
  const db = await openLocalDb(dbPath);
  try {
    await save(db, 'a.poison', 'A fictional poison fact.');
    await save(db, 'b.meeting', 'The fictional team meets on Tuesday.');
    await save(db, 'c.food', 'The fictional dog eats salmon.');
    const embedding = fakeEmbedding();
    const context = createLocalContext(db, { embedding });
    for (let search = 0; search < 2; search++) {
      const result = found(await ask(context, toolLine({ collection: 'shared', query: 'when do people gather' })));
      assert.deepEqual([result.method, result.degraded, result.pending_current_facts], ['hybrid', false, 1]);
      assert.equal(result.candidates.length, 2);
    }
    const spent = embedding.calls.filter(call => call.texts[0].startsWith('The ') || call.texts[0].includes('poison'));
    assert.ok(spent.length && spent.every(call => call.timeoutMs > 0 && call.timeoutMs <= 8000), 'on-query indexing has one budget');
    embedding.calls.length = 0;
    const res = await syncLocalEmbeddings(db, { embedding, force: true });
    assert.deepEqual([res.status, res.indexed, res.unavailable], ['retry_pending', 2, undefined]);
    assert.ok(embedding.calls.every(call => call.timeoutMs === undefined), 'reindex has no budget');
  } finally { db.close(); }
});

test('on-query indexing stops at its budget; a model that answers nothing ends the pass at once', async () => {
  const db = await openLocalDb(dbPath);
  try {
    for (let n = 0; n < 20; n++) await save(db, `fact.${n}`, `Fictional fact number ${n}.`);
    const slow = fakeEmbedding({ during: () => new Promise(resolve => setTimeout(resolve, 40)) });
    const res = await syncLocalEmbeddings(db, { embedding: slow, budgetMs: 150 });
    assert.equal(res.error_code, 'INDEX_BUDGET');
    assert.ok(res.indexed >= 1 && res.indexed < 10, String(res.indexed));
    assert.equal(count(db, VECTORS), res.indexed);
    const dead = fakeEmbedding({ during: () => { throw new Error('no model'); } });
    const none = await syncLocalEmbeddings(db, { embedding: dead });
    assert.deepEqual([none.unavailable, dead.calls.length], [true, 2]);
    const answer = found(await ask(createLocalContext(db, { embedding: dead }), toolLine({ collection: 'shared', query: 'number' })));
    assert.deepEqual([answer.method, answer.degraded], ['lexical', true]);
  } finally { db.close(); }
});

test('a fact that uses up the budget is not followed by a probe', async () => {
  const db = await openLocalDb(dbPath);
  try {
    await save(db, 'a.poison', 'A fictional poison fact.');
    const embedding = fakeEmbedding({ during: () => new Promise(resolve => setTimeout(resolve, 80)) });
    const res = await syncLocalEmbeddings(db, { embedding, budgetMs: 40 });
    assert.deepEqual([res.status, res.unavailable], ['retry_pending', undefined]);
    assert.deepEqual(embedding.calls.map(call => call.texts[0]), ['A fictional poison fact.']);
  } finally { db.close(); }
});

test('an answer that is refused has its body cancelled', async () => {
  const { manifest } = fakeRelease();
  let cancelled = 0;
  const fetchImpl = async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 500 });
  await assert.rejects(installModel({ modelsDir, manifest, fetchImpl }), /DOWNLOAD_FAILED/);
  assert.equal(cancelled, 1);
});

test('reindex names what it could not index, goes on, and exits 1', async () => {
  const db = await openLocalDb(dbPath);
  await save(db, 'a.poison', 'A fictional poison fact.', 'aurora');
  await save(db, 'b.meeting', 'The fictional team meets on Tuesday.');
  db.close();
  const preload = join(dir, 'ollama.mjs');
  await writeFile(preload, `globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/api/tags')) return Response.json({ models: [] });
  const { input } = JSON.parse(init.body);
  return input.some(t => t.includes('poison')) ? new Response('no', { status: 500 }) : Response.json({ embeddings: input.map(() => [1, 0]) });
};
`);
  const env = { ...process.env, SHARED_MEMORY_HOME: dir };
  for (const name of ['SHARED_MEMORY_DB', 'SHARED_MEMORY_OLLAMA_MODEL', 'SHARED_MEMORY_ATTESTATION', 'SHARED_MEMORY_KEYS_DIR']) delete env[name];
  const run = spawnSync(process.execPath, ['--experimental-sqlite', '--import', preload, CLI, 'reindex', '--ollama', 'fictional', '--db', dbPath, '--collection', 'aurora,shared'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Indexing incomplete in aurora \(EMBEDDING_UNAVAILABLE\)\. Indexed 1 fact/);
  const status = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'status', '--db', dbPath], { env: { ...env, SHARED_MEMORY_OLLAMA_MODEL: '' }, encoding: 'utf8', timeout: 30_000 });
  assert.match(status.stdout, /search by meaning is switched off: --ollama or SHARED_MEMORY_OLLAMA_MODEL is empty/);
});

const ollamaFake = async (url, init) => String(url).endsWith('/api/tags') ? Response.json({ models: [] })
  : Response.json({ embeddings: JSON.parse(init.body).input.map(() => vector) });

test('Studio Library and Context index while signing is possible, never while it is locked or Studio is read-only', async () => {
  const session = createSignerSession({ signer: { key_id: 'k-000000000000000000000001', sign: async () => '' } });
  session.lock('explicit');
  for (const [options, writes] of [[{ session }, 0], [{ sessionNotice: 'Read-only session' }, 0], [{}, 1]]) {
    const s = await studio({ pages, ollamaModel: 'fictional', fetchImpl: ollamaFake, ...options });
    try {
      await save(s.db, 'team.meeting', 'The fictional team meets on Tuesday.');
      for (const path of ['/library?q=meeting&collection=shared', '/context?collection=shared&topic=meeting']) {
        assert.equal((await s.get(path)).status, 200);
        assert.equal(count(s.db, VECTORS), writes, path);
        assert.equal(count(s.db, STAMPED), writes, path);
      }
    } finally { await s.cleanup(); }
  }
});

test('Studio rebuild follows --ollama, and an empty one switches the built-in model off', async () => {
  hollowModel(modelsDir);
  let embedded = 0;
  const provider = sharedProvider(modelsDir);
  provider.embed = async () => { embedded++; return vector; };
  for (const ollamaModel of ['', 'fictional']) {
    const s = await studio({ pages, modelsDir, ollamaModel, fetchImpl: ollamaFake });
    try {
      await setEmbeddings(s.db, true);
      await save(s.db, 'team.meeting', 'The fictional team meets on Tuesday.');
      assert.notEqual((await s.post('/settings/embeddings/reindex')).status, 303);
      const direct = await reindexBuiltin(s.db, owner, { modelsDir, ollamaModel, collections: ['shared'] });
      assert.equal(direct.ok, false);
      const html = await (await s.get('/settings')).text();
      assert.doesNotMatch(html, /action="\/settings\/embeddings\/reindex"/);
      assert.equal(/Search by meaning is switched off for this Studio/.test(html), ollamaModel === '');
    } finally { await s.cleanup(); }
  }
  assert.equal(embedded, 0);
});

test('closing Studio closes the model', async () => {
  const s = await studio({ pages, modelsDir });
  const provider = sharedProvider(modelsDir);
  let closed = 0;
  const close = provider.close.bind(provider);
  provider.close = async () => { closed++; await close(); };
  try {
    await s.app.dispose();
    assert.equal(closed, 1);
  } finally { await s.cleanup(); }
});

async function slowChild() {
  const path = join(dir, 'child.mjs');
  await writeFile(path, `process.on('disconnect', () => process.exit(0));
process.send({ ready: true });
const vector = Array.from({ length: 384 }, (_, i) => i ? 0 : 1);
process.on('message', ({ id, texts }) => setTimeout(() => process.send({ id, vectors: texts.map(() => vector) }), texts[0] === 'slow' ? 250 : texts[0] === 'hang' ? 60000 : 0));
`);
  return path;
}

test('a budget cut stops the model without a cooldown, and no old idle timer stops a later request', async () => {
  const provider = builtinEmbeddingProvider({ modelsDir: dir, childPath: await slowChild(), idleMs: 100 });
  try {
    await assert.rejects(provider.embed('hang', { timeoutMs: 40 }), { code: 'BUILTIN_BUDGET' });
    await provider.embed('again');
    await assert.rejects(provider.embed('late', { timeoutMs: 0 }), { code: 'BUILTIN_BUDGET' });
    await provider.embed('slow');
  } finally { await provider.close(); }
});

test('close returns when the model process never started', async () => {
  const provider = builtinEmbeddingProvider({ modelsDir: dir, childPath: await slowChild() });
  const real = process.execPath;
  let pending;
  try {
    process.execPath = join(dir, 'no-such-node');
    pending = assert.rejects(provider.embed('x'));
    await Promise.resolve(); await Promise.resolve();
  } finally { process.execPath = real; }
  let timer;
  await Promise.race([provider.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('close hung')), 3000); })]);
  clearTimeout(timer);
  await pending;
});

test('a linked models folder is used as it is: permissions kept, only our own files deleted', async () => {
  const { manifest, fetchImpl } = fakeRelease();
  const target = join(dir, 'elsewhere'), root = join(dir, 'models');
  await mkdir(target);
  await chmod(target, 0o755);
  await mkdir(root, { mode: 0o755 });
  await symlink(target, join(root, manifest.directory));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const uuid = '00000000-0000-4000-8000-000000000000';
  const live = `.partial-${process.pid}-${uuid}`, stale = `.partial-${dead}-${uuid}`, mine = '.partial-important-user-file';
  for (const name of [live, stale, mine]) await writeFile(join(target, name), 'x');
  await installModel({ modelsDir: root, manifest, fetchImpl });
  assert.equal((await stat(target)).mode & 0o777, 0o755);
  await deleteModelFiles(root, manifest);
  assert.deepEqual((await readdir(target)).sort(), [live, mine].sort(), 'a running install keeps its partial file');
  assert.ok((await lstat(join(root, manifest.directory))).isSymbolicLink());

  const fresh = join(dir, 'fresh', 'models');
  await installModel({ modelsDir: fresh, manifest, fetchImpl });
  for (const path of [fresh, join(fresh, manifest.directory)]) assert.equal((await stat(path)).mode & 0o777, 0o700);
});

test('trouble with this disk is reported as such, before downloading when it can be seen', async t => {
  const { manifest, fetchImpl, requests } = fakeRelease();
  await mkdir(join(modelsDir, manifest.directory, 'model.bin'), { recursive: true });
  const blocked = await installModel({ modelsDir, manifest, fetchImpl }).catch(error => error);
  assert.ok(blocked instanceof InstallError);
  assert.match(blocked.message, /DISK_FAILED.*model\.bin on this computer is not a file/);
  assert.equal(requests.length, 0);
  await deleteModelFiles(modelsDir, manifest);
  assert.ok((await stat(join(modelsDir, manifest.directory, 'model.bin'))).isDirectory());

  if (process.getuid?.() === 0) return t.diagnostic('running as root: read-only folders not checked');
  const locked = join(dir, 'locked');
  await mkdir(join(locked, manifest.directory), { recursive: true });
  await chmod(join(locked, manifest.directory), 0o500);
  try {
    const refused = await installModel({ modelsDir: locked, manifest, fetchImpl }).catch(error => error);
    assert.ok(refused instanceof InstallError, String(refused));
    assert.match(refused.message, /DISK_FAILED: this computer's disk/);
    assert.doesNotMatch(refused.message, /invalid/);
  } finally { await chmod(join(locked, manifest.directory), 0o700); }
});

test('a failed download says what was and was not kept', async () => {
  const { manifest, bodies, fetchImpl } = fakeRelease();
  bodies.delete('https://hub.invalid/model.bin');
  const said = [];
  const code = await embeddingsCommand('on', { databasePath: dbPath, modelsDir, manifest, fetchImpl, yes: true, out: () => {}, err: text => said.push(text) });
  assert.equal(code, 1);
  assert.match(said.join('\n'), /The setting was not changed; files already downloaded are kept/);
});

/** The setting, the resolver, the command, the CLI and Studio with the built-in model. Fictional data, no model. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { embeddingsCommand } from '../../local/embeddings/command.mjs';
import { closeSharedProviders, embeddingsEnabled, semanticMode, setEmbeddings } from '../../local/embeddings/resolve.mjs';
import { MANIFEST, defaultModelsDir } from '../../local/embeddings/manifest.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { pages as settingsPages } from '../../local/studio/pages/index.mjs';
import { studio } from './studio-testkit.mjs';
import { fakeRelease, hollowModel } from './embeddings-testkit.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
let dir, dbPath, modelsDir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'embeddings-local-'));
  dbPath = join(dir, 'memory.db');
  modelsDir = defaultModelsDir({ SHARED_MEMORY_HOME: dir });
});
afterEach(async () => {
  await closeSharedProviders();
  await rm(dir, { recursive: true, force: true });
});

const env = () => {
  const clean = { ...process.env, SHARED_MEMORY_HOME: dir };
  for (const name of ['SHARED_MEMORY_DB', 'SHARED_MEMORY_OLLAMA_MODEL', 'SHARED_MEMORY_ATTESTATION', 'SHARED_MEMORY_KEYS_DIR']) delete clean[name];
  return clean;
};
const cli = (args, { input, imports = [] } = {}) => spawnSync(process.execPath, ['--experimental-sqlite', ...imports, CLI, ...args], { env: env(), input, encoding: 'utf8', timeout: 30_000 });
const request = (context, name, args) => handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)
  .then(out => JSON.parse(out).result.structuredContent);
const save = (db, fact_id, content, extra = {}, collection = 'shared') =>
  setFactDirect(db, { collection, fact_id, content, source: 'fixture', ...extra }, ownerPrincipal({ collections: [collection] }), { unsigned: true });
async function seeded() {
  const db = await openLocalDb(dbPath);
  await save(db, 'team.meeting', 'The fictional team meets on Tuesday morning.');
  await save(db, 'pet.food', 'The fictional dog eats salmon kibble.');
  return db;
}

test('the setting is off by default and the resolver puts an explicit Ollama model first', async () => {
  const db = await openLocalDb(dbPath);
  try {
    assert.equal(embeddingsEnabled(db), false);
    hollowModel(modelsDir);
    assert.equal(semanticMode(db, { modelsDir }), 'off', 'files alone switch nothing on');
    await setEmbeddings(db, true);
    assert.equal(semanticMode(db, { modelsDir }), 'builtin');
    assert.equal(semanticMode(db, { modelsDir, ollamaModel: 'fictional' }), 'ollama');
    assert.equal(semanticMode(db, { modelsDir, ollamaModel: '' }), 'off');
    assert.equal(semanticMode(db, { modelsDir, builtin: false }), 'off');
    assert.equal(semanticMode(db, { modelsDir: join(dir, 'elsewhere') }), 'unavailable');
  } finally { db.close(); }
});

test('a running context follows the setting, and missing or broken files fall back to words', async () => {
  const db = await seeded();
  try {
    const context = createLocalContext(db, { modelsDir });
    const search = () => request(context, 'search_facts', { collection: 'shared', query: 'salmon kibble' });
    assert.equal((await search()).method, 'lexical');
    await setEmbeddings(db, true);
    const missing = await search();
    assert.deepEqual([missing.method, missing.degraded, context.embedding.fingerprint], ['lexical', false, null]);
    hollowModel(modelsDir);
    const broken = await search();
    assert.equal(context.embedding.fingerprint, MANIFEST.fingerprint);
    assert.deepEqual([broken.method, broken.degraded, broken.candidates[0].id], ['lexical', true, 'pet.food']);
    await setEmbeddings(db, false);
    assert.equal((await search()).degraded, false);
    assert.equal(context.vectors, undefined);
  } finally { db.close(); }
});

const fakeEmbedding = manifest => ({
  fingerprint: manifest.fingerprint, dimensions: 4,
  async embed(text) { return /meet|gather/.test(text) ? [1, 0, 0, 0] : /dog|pet/.test(text) ? [0, 1, 0, 0] : [0, 0, 1, 0]; },
  async embedMany(texts) { return Promise.all(texts.map(text => this.embed(text))); }
});

test('on asks first, changes nothing when the download fails, then indexes; off removes the vectors', async () => {
  (await seeded()).close();
  const release = fakeRelease(), { manifest } = release;
  const said = [], steps = [];
  const run = (action, extra = {}) => embeddingsCommand(action, { databasePath: dbPath, modelsDir, manifest, fetchImpl: release.fetchImpl,
    provider: () => fakeEmbedding(manifest), out: text => said.push(text), err: text => said.push(text), progress: text => steps.push(text), ...extra });
  const enabled = async () => { const db = await openLocalDb(dbPath); try { return embeddingsEnabled(db); } finally { db.close(); } };

  assert.equal(await run('on'), 2);
  assert.equal(await run('on', { confirm: async () => false }), 0);
  assert.equal(release.requests.length, 0);
  await assert.rejects(readdir(modelsDir), { code: 'ENOENT' });
  assert.equal(await run('on', { yes: true, fetchImpl: async () => { throw new Error('offline'); } }), 1);
  assert.equal(await enabled(), false);
  assert.equal(await run('on', { yes: true, provider: () => ({ embed: async () => { throw new Error('no memory'); } }) }), 1);
  assert.equal(await enabled(), false);

  assert.equal(await run('on', { confirm: async () => true }), 0);
  assert.equal(await enabled(), true);
  assert.match(said.join('\n'), /hub|huggingface/);
  assert.match(said.join('\n'), /2 fact\(s\) indexed/);
  assert.ok(steps.includes('Indexing facts: 2 of 2'));

  let db = await openLocalDb(dbPath);
  const embedding = fakeEmbedding(manifest);
  const context = createLocalContext(db, { embedding });
  const gathered = () => request(context, 'search_facts', { collection: 'shared', query: 'when do people gather' });
  assert.deepEqual((await gathered()).candidates.map(c => c.id), ['team.meeting']);
  await save(db, 'old.meeting', 'An expired fictional meeting.', { expires_at: '2999-01-01' });
  await gathered();
  db.raw.exec(`UPDATE memory_versions SET payload_json=json_set(payload_json,'$.expires_at','2000-01-01T00:00:00.000Z') WHERE fact_id='old.meeting'`);
  assert.deepEqual((await gathered()).candidates.map(c => c.id), ['team.meeting'], 'an expired fact never appears');
  await purgeFact(db, ownerPrincipal({ collections: ['shared'] }), { collection: 'shared', fact_id: 'team.meeting' });
  assert.deepEqual((await gathered()).candidates, []);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM local_memory_vectors WHERE fact_id='team.meeting'").get().n, 0);
  db.close();

  said.length = 0;
  assert.equal(await run('status'), 0);
  assert.match(said.join('\n'), /setting {7}on[\s\S]*model files {3}ready/);
  assert.equal(await run('off'), 0);
  assert.equal(await enabled(), false);
  db = await openLocalDb(dbPath);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM local_memory_vectors').get().n, 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM memory_facts WHERE indexed_fingerprint IS NOT NULL').get().n, 0);
  db.close();
  assert.equal(await run('off', { deleteFiles: true }), 0);
  await assert.rejects(readdir(join(modelsDir, manifest.directory)), { code: 'ENOENT' });
});

test('CLI: usage, status, confirmation without a terminal, and a failed download change nothing', async () => {
  for (const args of [['embeddings'], ['embeddings', 'maybe'], ['embeddings', 'on', 'extra'], ['search', 'x', '--delete-files'], ['embeddings', 'on', '--delete-files']]) {
    assert.equal(cli(args).status, 2, args.join(' '));
  }
  assert.match(cli(['status']).stdout, /search {8}words and exact IDs \(for search by meaning: "shared-memory embeddings on"\)/);
  assert.match(cli(['embeddings', 'status']).stdout, /setting {7}off[\s\S]*model files {3}missing/);
  const asked = cli(['embeddings', 'on'], { input: 'yes\n' });
  assert.equal(asked.status, 2);
  assert.match(asked.stdout, /registry\.npmjs\.org[\s\S]*huggingface\.co/);
  const offline = join(dir, 'offline.mjs');
  await writeFile(offline, "globalThis.fetch = async () => { throw new Error('no network in tests'); };\n");
  const failed = cli(['embeddings', 'on', '--yes'], { imports: ['--import', offline] });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Download failed.*The setting was not changed/);
  assert.match(cli(['embeddings', 'status']).stdout, /setting {7}off/);
  assert.match(cli(['reindex']).stderr, /reindex --ollama <model>/);
  assert.equal(cli(['embeddings', 'off']).status, 0);
});

test('CLI and serve with the model on but unusable: words still work, stdout stays clean', async () => {
  const db = await seeded();
  await save(db, 'other.note', 'A fictional note.', {}, 'aurora');
  await setEmbeddings(db, true);
  db.close();
  assert.match(cli(['status']).stdout, /words only: the built-in model is on but its files are missing or invalid/);
  assert.match(cli(['search', 'salmon']).stderr, /files are missing or invalid/);
  assert.match(cli(['search', 'salmon']).stdout, /pet\.food/);
  assert.equal(cli(['reindex']).status, 1);

  hollowModel(modelsDir);
  assert.match(cli(['status']).stdout, /words only: the built-in model is on but its files are missing or invalid/, 'right sizes, wrong contents');
  const found = cli(['search', 'salmon kibble']);
  assert.match(found.stdout, /pet\.food/);
  assert.match(found.stderr, /Semantic search unavailable/);
  const exact = cli(['search', 'pet.food']);
  assert.match(exact.stdout, /pet\.food/);
  assert.equal(exact.stderr, '', 'an ID found in one collection starts no model for the others');
  const block = cli(['context', '--collection', 'shared']);
  assert.equal(block.status, 0);
  assert.match(block.stdout, /salmon/);

  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_facts', arguments: { collection: 'shared', query: 'salmon kibble' } } }
  ];
  const served = cli(['serve'], { input: lines.map(l => JSON.stringify(l)).join('\n') + '\n' });
  assert.equal(served.status, 0);
  const answers = served.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(answers.map(a => a.id), [1, 2]);
  assert.equal(answers[1].result.structuredContent.degraded, true);
});

test('Studio shows the state and the command, in both languages, and never switches it on', async () => {
  const s = await studio({ pages: settingsPages, modelsDir });
  try {
    const off = await (await s.get('/settings')).text();
    assert.match(off, /Search by meaning \(built-in model\)/);
    assert.match(off, /shared-memory embeddings on --db/);
    assert.doesNotMatch(off, /action="\/settings\/embeddings/);
    assert.equal((await s.post('/settings/embeddings/reindex')).status, 503);
    const italian = await (await s.get('/settings', { headers: { cookie: `${s.cookie}; sm_studio_language=it` } })).text();
    assert.match(italian, /Ricerca per significato \(modello integrato\)/);
    await setEmbeddings(s.db, true);
    assert.match(await (await s.get('/settings')).text(), /files missing or invalid/);
    assert.doesNotMatch(await (await s.get('/library?q=fictional')).text(), /name="mode"/);
    hollowModel(modelsDir);
    assert.match(await (await s.get('/settings')).text(), /files missing or invalid/, 'contents are checked, not only sizes');
    assert.match(await (await s.get('/library?q=fictional')).text(), /Hybrid \(built-in model\)[\s\S]*Semantic search is unavailable/);
    assert.match(await (await s.get('/inspector')).text(), /Hybrid \(built-in model, local\)/);
  } finally { await s.cleanup(); }
});

/** Memory Inspector HTTP tests: explicit POST search over the real runtime, trust states, strict policy, XSS and read-only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { studio, afterPointReceipt, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import * as contextPage from '../../local/studio/pages/context.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as activity from '../../local/studio/pages/activity.mjs';
import * as health from '../../local/studio/pages/health.mjs';
import * as trustPage from '../../local/studio/pages/trust.mjs';
import { saveFactDirect, deleteFactDirect, purgeFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { ollamaEmbeddingProvider, syncLocalEmbeddings } from '../../local/ollama.mjs';

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
let t;
beforeEach(async () => { t = await studio({ pages: [inspector] }); });
afterEach(async () => { await t?.cleanup(); t = null; });

const save = (id, content, extra = {}, options = {}) => saveFactDirect(t.db, owner, { collection: 'shared', fact_id: id, content, expected_version: 0, source: 'fictional fixture', ...extra }, options);
const hidden = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1];

/** Whole-database snapshot, including local usage, signing trace and every ledger table. */
async function snapshotAll(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;
  const out = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()).results;
  return JSON.stringify(out);
}

/** Deterministic local Ollama mock: returns identical vectors and lets a test mutate during the context query embed. */
function hybridFetch({ query, onQuery } = {}) {
  let queryCalls = 0;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'embed-test', digest: 'd1' }] }), { status: 200 });
    if (target.endsWith('/api/embed')) {
      const payload = JSON.parse(init.body);
      const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
      for (const input of inputs) {
        if (input !== query) continue;
        queryCalls++;
        if (queryCalls === 2) await onQuery?.();
      }
      return new Response(JSON.stringify({ embeddings: inputs.map(() => [1, 0, 0]) }), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls, queryCalls: () => queryCalls };
}

test('GET only shows a POST form; POST returns real engine, trust and context output; nothing is written or counted', async () => {
  await save('tea.one', 'Prefers green tea in the afternoon.');
  await save('coffee.one', 'Drinks coffee in the morning.');
  const before = await snapshotAll(t.db);
  const get = await t.get('/inspector');
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  const form = await get.text();
  assert.match(form, /aria-current="page">Inspector/);
  assert.match(form, /<form class="filters" method="post" action="\/inspector"/);
  assert.match(form, /<input type="hidden" name="csrf" value="[^"]+"/);
  assert.match(form, /<select id="inspector-collection" name="collection">/);
  assert.match(form, /<input type="search" id="q" name="q"[^>]* data-search/);
  assert.doesNotMatch(form, /id="inspector-mode"/, 'no mode choice without Ollama');
  assert.doesNotMatch(form, /Hybrid \(Ollama/);
  assert.match(form, /Read-only/);
  assert.match(form, /<details class="about-view"><summary>About this view<\/summary>[\s\S]*POST with CSRF and <span class="mono">no-store<\/span>, so the query never appears in the URL/);
  assert.doesNotMatch(form, /Search result|Context compiler output/);
  assert.equal((await t.get('/inspector?q=green+tea')).status, 200);
  assert.doesNotMatch(await (await t.get('/inspector?q=green+tea')).text(), /Prefers green tea|Search result/);

  const res = await t.post('/inspector', { collection: 'shared', q: 'green tea', mode: 'lexical', budget: '2000' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null, 'no redirect and no query string');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /Search result/);
  assert.match(html, /tea\.one/);
  assert.doesNotMatch(html, /coffee\.one/);
  assert.match(html, /Method returned<\/dt><dd[^>]*><span class="mono">lexical/);
  assert.match(html, /Channels<\/dt><dd[^>]*><span class="mono">lexical/);
  assert.match(html, /Lexical BM25 score/);
  assert.match(html, /#1 <a href="\/library\/fact\/shared\/tea\.one"/);
  assert.match(html, /fictional fixture/);
  assert.match(html, /v1/);
  assert.match(html, /Signature status/);
  assert.match(html, /unsigned/);
  assert.match(html, /UNSIGNED_RECEIPT/);
  assert.match(html, /Evidence status/);
  assert.match(html, /not checked/);
  assert.match(html, /NO_EVIDENCE/);
  assert.match(html, /Explicit conflict/);
  assert.match(html, /Context compiler output/);
  assert.match(html, /Estimated tokens/);
  assert.match(html, /characters ÷ 4/);
  assert.match(html, /<pre id="inspector-context" tabindex="0" aria-label="Context text">/);
  assert.match(html, /Prefers green tea in the afternoon\./);
  assert.match(html, /data-copy-target="inspector-context"/);
  assert.doesNotMatch(html, /coffee\.one/);
  assert.equal(await snapshotAll(t.db), before);
  assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_local_usage').first()).n, 0);
});

test('collection authorization, CSRF, Origin, repeated fields and invalid input are refused with no writes', async () => {
  await saveFactDirect(t.db, owner, { collection: 'aurora', fact_id: 'aurora.secret', content: 'Aurora private secret text.', expected_version: 0, source: 'fixture' });
  await save('shared.ok', 'Shared visible text.');
  const limited = await studio({ pages: [inspector], collections: ['shared'] });
  try {
    const before = await snapshotAll(limited.db);
    const form = await (await limited.get('/inspector')).text();
    assert.match(form, /<option value="shared"/);
    assert.doesNotMatch(form, /<option value="aurora"/);
    assert.doesNotMatch(form, /Aurora private secret text/);
    const forbidden = await limited.post('/inspector', { collection: 'aurora', q: 'aurora', budget: '2000' });
    assert.equal(forbidden.status, 403);
    const forbiddenHtml = await forbidden.text();
    assert.match(forbiddenHtml, /not allowed/);
    assert.doesNotMatch(forbiddenHtml, /Aurora private secret text|aurora\.secret/);
    assert.equal((await limited.post('/inspector', { collection: 'shared', q: 'shared', budget: '2000' }, { csrf: 'bad' })).status, 403);
    assert.equal((await limited.post('/inspector', { collection: 'shared', q: 'shared', budget: '2000' }, { headers: { origin: 'http://127.0.0.1:1' } })).status, 403);
    const missingOrigin = await limited.app(new Request('http://127.0.0.1:43210/inspector', { method: 'POST', headers: { cookie: limited.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${limited.csrf}&collection=shared&q=shared&budget=2000` }));
    assert.equal(missingOrigin.status, 403);
    const wrongType = await limited.app(new Request('http://127.0.0.1:43210/inspector', { method: 'POST', headers: { cookie: limited.cookie, origin: 'http://127.0.0.1:43210', 'content-type': 'text/plain' }, body: `csrf=${limited.csrf}&collection=shared&q=shared` }));
    assert.equal(wrongType.status, 415);
    const repeated = await limited.app(new Request('http://127.0.0.1:43210/inspector', { method: 'POST', headers: { cookie: limited.cookie, origin: 'http://127.0.0.1:43210', 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${limited.csrf}&collection=shared&collection=aurora&q=shared&budget=2000` }));
    assert.equal(repeated.status, 400);
    for (const [fields, status] of [
      [{ collection: 'shared', q: 'a', budget: '2000' }, 400],
      [{ collection: 'shared', q: '   ', budget: '2000' }, 400],
      [{ collection: 'shared', q: 'shared', mode: 'semantic', budget: '2000' }, 400],
      [{ collection: 'shared', q: 'shared', budget: '199' }, 400],
      [{ collection: 'shared', q: 'shared', budget: 'abc' }, 400],
      [{ collection: 'bad collection', q: 'shared', budget: '2000' }, 400]
    ]) {
      const res = await limited.post('/inspector', fields);
      assert.equal(res.status, status, JSON.stringify(fields));
      assert.match(await res.text(), /Check the form values|Search text must be|budget is an integer|IDs use/);
    }
    assert.equal(await snapshotAll(limited.db), before);
  } finally { await limited.cleanup(); }
});

test('XSS in query, fact text and source is escaped in search and context output', async () => {
  await save('xss.fact', XSS, { source: XSS });
  const res = await t.post('/inspector', { collection: 'shared', q: 'xss', budget: '2000' });
  assert.equal(res.status, 200);
  const html = await res.text();
  assertNoRawXss(assert, html);
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  const query = await t.post('/inspector', { collection: 'shared', q: `<script>alert(1)</script> ${XSS}`, budget: '2000' });
  assert.equal(query.status, 200);
  assertNoRawXss(assert, await query.text());
});

test('advisory mode shows real unsigned, verified, contested and tampered states without inventing trust', async () => {
  await save('unsigned.one', 'Advisory route unsigned note.');
  const keysDir = join(t.dir, 'keys');
  await createLocalKey(t.db, { keysDir, label: 'fictional inspector key' });
  await save('signed.one', 'Advisory route signed note.', {}, { keysDir });
  await save('base.conflict', 'Advisory route base option.', {}, { keysDir });
  await save('other.conflict', 'Advisory route other option.', { links: [{ target_id: 'base.conflict', type: 'contradicts' }] }, { keysDir });
  const res = await t.post('/inspector', { collection: 'shared', q: 'advisory route', budget: '2000' });
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const id of ['unsigned.one', 'signed.one', 'base.conflict', 'other.conflict']) assert.match(html, new RegExp(id.replace('.', '\\.')));
  assert.match(html, /UNSIGNED_RECEIPT/);
  assert.match(html, /verified/);
  assert.match(html, /contested/);
  assert.match(html, /contradicts \(outgoing\): <a href="\/library\/fact\/shared\/base\.conflict">base\.conflict<\/a>/);
  assert.match(html, /contradicts \(incoming\): <a href="\/library\/fact\/shared\/other\.conflict">other\.conflict<\/a>/);
  assert.match(html, /Key fingerprint/);
  assert.match(html, /Late attestation/);

  const row = await t.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'signed.one').first();
  const payload = JSON.parse(row.payload_json);
  payload.content = 'Advisory route tampered note.';
  await t.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'signed.one').run();
  const before = await snapshotAll(t.db);
  const tampered = await t.post('/inspector', { collection: 'shared', q: 'advisory route', budget: '2000' });
  assert.equal(tampered.status, 200);
  const tamperedHtml = await tampered.text();
  assert.match(tamperedHtml, /tampered/);
  assert.match(tamperedHtml, /PAYLOAD_DIGEST_MISMATCH|TAMPERED/);
  assert.match(tamperedHtml, /Advisory route tampered note\./);
  assert.equal(await snapshotAll(t.db), before);
});

test('strict mode withholds unsigned and tampered candidates and fails closed for context', async () => {
  const strictStudio = await studio({ pages: [inspector], attestationMode: 'strict' });
  try {
    const keysDir = join(strictStudio.dir, 'keys');
    await saveFactDirect(strictStudio.db, owner, { collection: 'shared', fact_id: 'unsigned.secret', content: 'Strict route unsigned secret.', expected_version: 0, source: 'fixture' });
    await createLocalKey(strictStudio.db, { keysDir, label: 'fictional strict key' });
    await saveFactDirect(strictStudio.db, owner, { collection: 'shared', fact_id: 'signed.visible', content: 'Strict route signed visible.', expected_version: 0, source: 'fixture' }, { keysDir });
    await saveFactDirect(strictStudio.db, owner, { collection: 'shared', fact_id: 'tampered.secret', content: 'Strict route tampered secret.', expected_version: 0, source: 'fixture' }, { keysDir });
    const row = await strictStudio.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'tampered.secret').first();
    const payload = JSON.parse(row.payload_json);
    payload.content = 'Strict route tampered secret modified.';
    await strictStudio.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'tampered.secret').run();
    const before = await snapshotAll(strictStudio.db);
    const res = await strictStudio.post('/inspector', { collection: 'shared', q: 'strict route', budget: '2000' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /signed\.visible/);
    assert.match(html, /Strict route signed visible\./);
    assert.doesNotMatch(html, /unsigned\.secret|Strict route unsigned secret/);
    assert.doesNotMatch(html, /tampered\.secret|Strict route tampered secret/);
    assert.match(html, /2 candidate\(s\) withheld in strict mode/);
    assert.match(html, /Context withheld in strict mode/);
    assert.doesNotMatch(html, /id="inspector-context"/);
    assert.match(html, /Reason:/);

    const contextOk = await strictStudio.post('/inspector', { collection: 'shared', q: 'visible', budget: '2000' });
    assert.equal(contextOk.status, 200);
    const okHtml = await contextOk.text();
    assert.match(okHtml, /id="inspector-context"/);
    assert.match(okHtml, /Strict route signed visible\./);
    assert.doesNotMatch(okHtml, /unsigned\.secret|tampered\.secret/);
    assert.equal(await snapshotAll(strictStudio.db), before);
  } finally { await strictStudio.cleanup(); }
});

test('strict hybrid context is compiled once and that exact verified build supplies text and metadata', async () => {
  const query = 'singletopic';
  const mock = hybridFetch({ query });
  const s = await studio({ pages: [inspector], attestationMode: 'strict', ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional strict hybrid key' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'single.fact', content: 'Singletopic signed fact text.', expected_version: 0, source: 'fixture' }, { keysDir });
    const before = await snapshotAll(s.db);
    const res = await s.post('/inspector', { collection: 'shared', q: query, mode: 'hybrid', budget: '2000' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /single\.fact/);
    assert.match(html, /Singletopic signed fact text\./);
    assert.match(html, /Context compiler output/);
    assert.match(html, /id="inspector-context"/);
    assert.match(html, /Estimated tokens/);
    assert.match(html, /Included<\/dt><dd>1/);
    assert.equal(mock.queryCalls(), 2, 'one query embed for search and exactly one for the single strict context build');
    assert.equal(await snapshotAll(s.db), before, 'hybrid inspection does not refresh or otherwise write the vector index');
  } finally { await s.cleanup(); }
});

test('Hybrid reads pre-indexed semantic matches on SQLite without refreshing the index', async () => {
  const query = 'astronomy';
  const mock = hybridFetch({ query });
  const s = await studio({ pages: [inspector], ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  try {
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'indexed.fixture', content: 'Fictional stargazing class.',
      source: 'fixture', expected_version: 0 });
    const embedding = ollamaEmbeddingProvider({ model: 'embed-test', fetchImpl: mock.fetchImpl });
    const indexed = await syncLocalEmbeddings(s.db, { embedding, collections: ['shared'] });
    assert.equal(indexed.status, 'ok');
    assert.equal(indexed.indexed, 1);
    // Same mocked vector if embedded, but it does not exist in the index.
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'pending.fixture', content: 'Fictional planetarium class.',
      source: 'fixture', expected_version: 0 });
    const before = await snapshotAll(s.db);
    const res = await s.post('/inspector', { collection: 'shared', q: query, mode: 'hybrid', budget: '2000' });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /indexed\.fixture/);
    assert.match(html, /<dt>Channels<\/dt><dd><span class="mono">semantic<\/span><\/dd>/);
    assert.match(html, /<dt>Pending current facts<\/dt><dd><span class="mono">1<\/span><\/dd>/);
    assert.match(html, /id="inspector-context"[^>]*>[\s\S]*?Fictional stargazing class\./);
    assert.doesNotMatch(html, /pending\.fixture|Fictional planetarium class/);
    assert.equal(mock.queryCalls(), 2);
    assert.equal(await snapshotAll(s.db), before);
  } finally { await s.cleanup(); }
});

test('Inspector disables remote Hybrid even when another view permits it; lexical is offline', async () => {
  let requests = 0;
  const s = await studio({ pages: [inspector], ollamaModel: 'fictional-model', ollamaHost: 'https://fictional-backend.invalid:8443/path',
    allowRemoteOllama: true, fetchImpl: async () => { requests++; throw new Error('test must never send a request'); } });
  try {
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'lexical.fixture', content: 'Fictional offline example.', expected_version: 0 });
    const fetchPage = await s.get('/inspector');
    const forged = await s.post('/inspector', { collection: 'shared', mode: 'hybrid', q: 'offline' });
    const lexical = await s.post('/inspector', { collection: 'shared', mode: 'lexical', q: 'offline' });
    assert.equal(fetchPage.status, 200);
    assert.equal(forged.status, 400);
    assert.equal(lexical.status, 200);
    for (const html of await Promise.all([fetchPage.text(), forged.text()])) {
      assert.match(html, /Hybrid is unavailable in Inspector: it requires a loopback Ollama endpoint/);
      assert.doesNotMatch(html, /value="hybrid"|fictional-backend|8443|fictional-model|lexical\.fixture/);
    }
    assert.match(await lexical.text(), /Fictional offline example/);
    assert.equal(requests, 0);
  } finally { await s.cleanup(); }
});

test('Studio strict labels owner audit views and never compiles or offers its standalone Context', async () => {
  let requests = 0;
  const s = await studio({ pages: [contextPage, library, activity, health, trustPage, inspector], attestationMode: 'strict',
    ollamaModel: 'fictional-model', fetchImpl: async () => { requests++; throw new Error('strict Context must not compile'); } });
  try {
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'audit.fixture', content: 'Fictional unsigned audit evidence.', expected_version: 0 });
    for (const path of ['/library', '/library/fact/shared/audit.fixture', '/activity', '/health']) {
      const res = await s.get(path);
      assert.equal(res.status, 200, path);
      const html = await res.text();
      assert.match(html, /Owner view\./);
      assert.match(html, /<details class="about-view"><summary>About this view<\/summary>[\s\S]*not a strict-filtered MCP response/);
      if (path.startsWith('/library')) assert.match(html, /Fictional unsigned audit evidence/);
    }
    const trust = await (await s.get('/trust')).text();
    assert.match(trust, /standalone Context preview is unavailable/);
    assert.match(trust, /process uses its own mode/);
    for (const path of ['/context', '/context?collection=shared&topic=unsigned&budget=200']) {
      const res = await s.get(path);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /No context is compiled or shown here in strict mode/);
      assert.match(html, /href="\/inspector">Inspector/);
      assert.doesNotMatch(html, /context-text|Fictional unsigned audit evidence|audit\.fixture|aria-label="Context settings"/);
    }
    const strict = await s.post('/inspector', { collection: 'shared', mode: 'lexical', q: 'unsigned' });
    const strictHtml = await strict.text();
    assert.match(strictHtml, /Context withheld in strict mode/);
    assert.doesNotMatch(strictHtml, /Fictional unsigned audit evidence|audit\.fixture/);
    assert.equal(requests, 0);
  } finally { await s.cleanup(); }
});

test('both outputs are withheld on ledger changes during context awaits for update, delete, purge and validity changes', async () => {
  const query = 'mutationtopic';
  const cases = [
    { name: 'update', apply: s => saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'mutation.fact', expected_version: 1, content: 'Mutationtopic fresh content new.', source: 'fixture' }) },
    { name: 'delete', apply: s => deleteFactDirect(s.db, owner, { collection: 'shared', fact_id: 'mutation.fact', expected_version: 1 }) },
    { name: 'purge', apply: s => purgeFactDirect(s.db, owner, { collection: 'shared', fact_id: 'mutation.fact', expected_version: 1, confirm: 'permanent' }) },
    { name: 'expire', apply: s => saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'mutation.fact', expected_version: 1, content: 'Mutationtopic stale secret old.', source: 'fixture', valid_from: '2019-01-01', expires_at: '2020-01-01' }) }
  ];
  for (const mutation of cases) {
    let s;
    let mutated = false;
    const mock = hybridFetch({ query, onQuery: async () => {
      if (mutated) return;
      mutated = true;
      await mutation.apply(s);
    } });
    s = await studio({ pages: [inspector], ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
    try {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'mutation.fact', content: 'Mutationtopic stale secret old.', expected_version: 0, source: 'fixture' });
      const res = await s.post('/inspector', { collection: 'shared', q: query, mode: 'hybrid', budget: '2000' });
      assert.equal(res.status, 200, mutation.name);
      const html = await res.text();
      assert.equal(mutated, true, mutation.name);
      assert.equal(mock.queryCalls(), 2, `${mutation.name}: search + one context build`);
      assert.match(html, /Inspection withheld: the ledger changed/, mutation.name);
      assert.doesNotMatch(html, /mutation\.fact|Mutationtopic stale secret old\.|Mutationtopic fresh content new\.|id="inspector-context"/, mutation.name);
      assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM memory_local_usage').first()).n, 0, mutation.name);
    } finally { await s.cleanup(); }
  }
});

test('strict mutation during context withholds both stale search text and unverified context fail-closed', async () => {
  const query = 'stricttopic';
  let s, mutated = false;
  const mock = hybridFetch({ query, onQuery: async () => {
    if (mutated) return;
    mutated = true;
    const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'strict.mutated').first();
    const payload = JSON.parse(row.payload_json);
    payload.content = 'Stricttopic tampered content.';
    await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'strict.mutated').run();
  } });
  s = await studio({ pages: [inspector], attestationMode: 'strict', ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional strict mutation key' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.mutated', content: 'Stricttopic original content.', expected_version: 0, source: 'fixture' }, { keysDir });
    const res = await s.post('/inspector', { collection: 'shared', q: query, mode: 'hybrid', budget: '2000' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal(mutated, true);
    assert.equal(mock.queryCalls(), 2);
    assert.match(html, /Inspection withheld: the ledger changed/);
    assert.doesNotMatch(html, /id="inspector-context"/);
    assert.doesNotMatch(html, /Stricttopic original content\.|Stricttopic tampered content\./);
  } finally { await s.cleanup(); }
});

test('Inspector fences both outputs when a later candidate is verified after the context', async () => {
  let s, wrapped, laterId, earlierId;
  const query = 'fencetopic';
  const mock = hybridFetch({ query });
  s = await studio({ pages: [inspector], attestationMode: 'strict', ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl,
    wrapDb: db => (wrapped = afterPointReceipt(db, 6, async id => {
      laterId = id;
      earlierId = id === 'fence.a' ? 'fence.b' : 'fence.a';
      await purgeFactDirect(db, owner, { collection: 'shared', fact_id: earlierId, expected_version: 1, confirm: 'permanent' });
    })).db });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional publication fence' });
    for (const [id, content] of [['fence.a', 'Fencetopic fills copper vessels.'], ['fence.b', 'Fencetopic schedules astronomy classes.']]) {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: id, content, expected_version: 0 }, { keysDir });
    }
    const res = await s.post('/inspector', { collection: 'shared', q: query, mode: 'hybrid', budget: '2000' });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.equal(wrapped.reads(), 6, 'two candidates, checked by search, context and final search');
    assert.ok(earlierId && laterId && earlierId !== laterId);
    assert.equal(mock.queryCalls(), 2);
    assert.match(html, /Inspection withheld: the ledger changed/);
    assert.doesNotMatch(html, /fence\.[ab]|copper vessels|astronomy classes|id="inspector-context"/);
  } finally { await s.cleanup(); }
});

test('Inspector fences expiry during its final strict search verification without a SQLite write', async tc => {
  let clock = Date.now(), wrapped;
  const expires = clock + 60_000;
  tc.mock.method(Date, 'now', () => clock);
  const s = await studio({ pages: [inspector], attestationMode: 'strict',
    wrapDb: db => (wrapped = afterPointReceipt(db, 3, () => { clock = expires; })).db });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional inspector expiry' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'expiry.fence', content: 'Expiryfixture opaque content.',
      valid_from: '2020-01-01', expires_at: new Date(expires).toISOString(), expected_version: 0 }, { keysDir });
    const before = await snapshotAll(s.db);
    const res = await s.post('/inspector', { collection: 'shared', q: 'expiryfixture', mode: 'lexical', budget: '2000' });
    assert.equal(res.status, 200);
    assert.equal(wrapped.reads(), 3);
    const html = await res.text();
    assert.match(html, /Inspection withheld:.*a fact expired/);
    assert.doesNotMatch(html, /expiry\.fence|opaque content|id="inspector-context"/);
    assert.equal(await snapshotAll(s.db), before);
  } finally { await s.cleanup(); }
});

test('no results, deleted/expired/purged facts and hidden evidence targets are never exposed', async () => {
  await save('evidence.fact', 'Evidence fact about visible topic.', {
    links: [{ target_id: 'ghost.hidden', type: 'depends_on' }],
    witnesses: [{ kind: 'fact_version', fact_id: 'ghost.witness', version: 1 }, { kind: 'file_exists', path: 'docs/ghost.txt' }]
  });
  await save('deleted.fact', 'Ghostword deleted secret.');
  await deleteFactDirect(t.db, owner, { collection: 'shared', fact_id: 'deleted.fact', expected_version: 1 });
  await save('expired.fact', 'Ghostword expired secret.', { valid_from: '2019-01-01', expires_at: '2020-01-01' });
  await save('purged.fact', 'Ghostword purged secret.');
  await purgeFactDirect(t.db, owner, { collection: 'shared', fact_id: 'purged.fact', expected_version: 1, confirm: 'permanent' });

  const empty = await t.post('/inspector', { collection: 'shared', q: 'ghostword', budget: '2000' });
  assert.equal(empty.status, 200);
  const emptyHtml = await empty.text();
  assert.match(emptyHtml, /No candidates returned/);
  assert.match(emptyHtml, /No matches for this topic/);
  assert.doesNotMatch(emptyHtml, /Ghostword deleted secret|Ghostword expired secret|Ghostword purged secret/);
  assert.doesNotMatch(emptyHtml, /deleted\.fact|expired\.fact|purged\.fact/);

  const evidence = await t.post('/inspector', { collection: 'shared', q: 'evidence', budget: '2000' });
  assert.equal(evidence.status, 200);
  const evidenceHtml = await evidence.text();
  assert.match(evidenceHtml, /evidence\.fact/);
  assert.match(evidenceHtml, /TARGET_NOT_ELIGIBLE/);
  assert.match(evidenceHtml, /WORKSPACE_UNAVAILABLE/);
  assert.match(evidenceHtml, /not checked/);
  assert.doesNotMatch(evidenceHtml, /ghost\.hidden|ghost\.witness|docs\/ghost\.txt/);
});

test('only really available modes are offered; hybrid offline degrades and says so', async () => {
  let calls = 0;
  const hybrid = await studio({ pages: [inspector], ollamaModel: 'embed-test', fetchImpl: async () => { calls++; throw new Error('offline'); } });
  try {
    await saveFactDirect(hybrid.db, owner, { collection: 'shared', fact_id: 'tea.mode', content: 'Mode fact about green tea.', expected_version: 0, source: 'fixture' });
    const form = await (await hybrid.get('/inspector')).text();
    assert.match(form, /id="inspector-mode" name="mode"/);
    assert.match(form, /value="lexical" selected>Lexical/);
    assert.match(form, /value="hybrid">Hybrid \(Ollama, local\)/);
    const lexical = await hybrid.post('/inspector', { collection: 'shared', q: 'green tea', mode: 'lexical', budget: '2000' });
    assert.equal(lexical.status, 200);
    assert.match(await lexical.text(), /tea\.mode/);
    assert.equal(calls, 0, 'selecting lexical sends neither search nor context to Ollama, even when configured');
    const offline = await hybrid.post('/inspector', { collection: 'shared', q: 'green tea', mode: 'hybrid', budget: '2000' });
    assert.equal(offline.status, 200);
    const html = await offline.text();
    assert.match(html, /tea\.mode/);
    assert.match(html, /Method returned<\/dt><dd[^>]*><span class="mono">lexical/);
    assert.match(html, /Degraded<\/dt><dd>true/);
    assert.match(html, /SEMANTIC_UNAVAILABLE/);
    assert.equal(calls, 2, 'explicit hybrid attempts the search and one context compile, then falls back');
  } finally { await hybrid.cleanup(); }
});

test('Inspector POST stays available while the signer session is locked and needs no signer', async () => {
  const locked = await studio({ pages: [inspector], session: {
    status: () => ({ status: 'locked', code: 'SESSION_EXPIRED' }),
    assertActive() { throw new Error('SESSION_EXPIRED'); },
    dispose() {}
  } });
  try {
    await saveFactDirect(locked.db, owner, { collection: 'shared', fact_id: 'locked.one', content: 'Locked session can still inspect this text.', expected_version: 0, source: 'fixture' });
    const before = await snapshotAll(locked.db);
    const res = await locked.post('/inspector', { collection: 'shared', q: 'inspect', budget: '2000' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Read-only session/);
    assert.match(html, /locked\.one/);
    assert.match(html, /Locked session can still inspect this text\./);
    assert.equal(await snapshotAll(locked.db), before);
  } finally { await locked.cleanup(); }
});

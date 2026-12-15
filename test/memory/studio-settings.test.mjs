/** Settings page: config, Ollama check/reindex with a mock fetch (no live inference, no network), escaping. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as settings from '../../local/studio/pages/settings.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
afterEach(async () => { await t?.cleanup(); t = null; });
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });

function mockFetch({ offline = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ?? null });
    if (offline) throw new Error('connect ECONNREFUSED');
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'embed-test:latest', digest: 'd1' }, { name: '<b>odd</b>' }] }), { status: 200 });
    if (String(url).endsWith('/api/embed')) return new Response(JSON.stringify({ embeddings: [].concat(JSON.parse(init.body).input).map(x => [1, (x.length % 5) + 1, 0.25]) }), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls };
}

test('settings render collections, config snippets with copy buttons and the transfer link; GET makes no network call', async () => {
  const mock = mockFetch();
  t = await studio({ pages: [settings], dbPath: '/tmp/fictional-memory.db', ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'a', content: 'x', expected_version: 0 });
  const before = await t.snapshot();
  const html = await (await t.get('/settings')).text();
  assert.equal(mock.calls.length, 0, 'GET never contacts Ollama');
  assert.equal(await t.snapshot(), before);
  assert.match(html, /<h2 id="col-h">Collections<\/h2>/);
  assert.match(html, /<th scope="row">shared<\/th><td>1 of 200<\/td>/);
  assert.match(html, /fictional-memory\.db/);
  assert.match(html, /<pre id="cfg-claude-code"[^>]*>.*claude mcp add/s);
  assert.match(html, /data-copy-target="cfg-claude-code"[^>]*aria-label="Copy claude-code setup to the clipboard"[^>]* hidden>/);
  assert.match(html, /<pre id="cfg-instructions"/);
  assert.match(html, /href="\/settings\/import"/);
  assert.match(html, /Local file on this computer\. No cloud\./);
  assert.match(html, /aria-current="page">Settings/);
  assert.match(html, /Loopback<\/dt><dd><span class="status-pill pill-current">yes/);
});

test('without Ollama the page says so and offers no check or reindex', async () => {
  t = await studio({ pages: [settings] });
  const html = await (await t.get('/settings')).text();
  assert.match(html, /Not configured/);
  assert.doesNotMatch(html, /action="\/settings\/ollama/);
  assert.equal((await t.post('/settings/ollama/check', {})).status, 400);
  assert.equal((await t.post('/settings/ollama/reindex', {})).status, 400);
});

test('check reads the model list only, sends no text, and escapes what Ollama says', async () => {
  const mock = mockFetch();
  t = await studio({ pages: [settings], ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'secret', content: 'Fictional private text plum-17', expected_version: 0 });
  const res = await t.post('/settings/ollama/check', {});
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /the model embed-test is installed/);
  assert.match(html, /&#60;b&#62;odd&#60;\/b&#62;/);
  assert.doesNotMatch(html, /<b>odd/);
  assert.equal(mock.calls.length, 1);
  assert.match(mock.calls[0].url, /^http:\/\/127\.0\.0\.1:11434\/api\/tags$/);
  assert.equal(mock.calls[0].body, null);
});

test('reindex builds local vectors through the mock and redirects with a count; facts are untouched', async () => {
  const mock = mockFetch();
  t = await studio({ pages: [settings], ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'one', content: 'First fact to embed.', expected_version: 0 });
  const factsBefore = JSON.stringify((await t.db.prepare('SELECT * FROM memory_versions').all()).results);
  const res = await t.post('/settings/ollama/reindex', {});
  assert.equal(res.status, 303);
  const url = location(res);
  assert.equal(url.pathname, '/settings');
  assert.equal(url.searchParams.get('notice'), 'reindexed');
  assert.match(await (await t.get(url.pathname + url.search)).text(), /Reindexed \d+ fact\(s\)\./);
  assert.ok((await t.db.prepare('SELECT COUNT(*) n FROM local_memory_vectors').first()).n >= 1);
  assert.equal(JSON.stringify((await t.db.prepare('SELECT * FROM memory_versions').all()).results), factsBefore);
});

test('offline Ollama is reported, lexical data stay intact; a remote host is refused without any call', async () => {
  const offline = mockFetch({ offline: true });
  t = await studio({ pages: [settings], ollamaModel: 'embed-test', fetchImpl: offline.fetchImpl });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'one', content: 'First fact.', expected_version: 0 });
  const before = await t.snapshot();
  for (const path of ['/settings/ollama/check', '/settings/ollama/reindex']) {
    const res = await t.post(path, {});
    assert.equal(res.status, 503, path);
    assert.match(await res.text(), /Ollama is not available/);
  }
  assert.equal(await t.snapshot(), before);
  await t.cleanup();
  const remote = mockFetch();
  t = await studio({ pages: [settings], ollamaModel: 'embed-test', ollamaHost: 'http://example.org:11434', fetchImpl: remote.fetchImpl });
  const res = await t.post('/settings/ollama/check', {});
  assert.equal(res.status, 400);
  assert.match(await res.text(), /not configured or its host is not valid/);
  assert.equal(remote.calls.length, 0);
  assert.equal((await t.post('/settings/ollama/reindex', {})).status, 400);
  assert.equal(remote.calls.length, 0);
});

test('hostile model, host and collection text is escaped; methods are strict', async () => {
  const bad = mockFetch();
  t = await studio({ pages: [settings], ollamaModel: XSS.replace(/\s/g, ''), ollamaHost: 'http://127.0.0.1:11434/' + encodeURIComponent('<x>'), fetchImpl: bad.fetchImpl });
  const html = await (await t.get('/settings')).text();
  assertNoRawXss(assert, html);
  assert.equal((await t.post('/settings', {})).status, 405);
  assert.equal((await t.get('/settings/ollama/check')).status, 405);
  assert.equal((await t.post('/settings/ollama/check', {}, { csrf: 'bad' })).status, 403);
});

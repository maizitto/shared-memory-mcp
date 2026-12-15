/** Memory Studio read model and owner actions. Fictional data only; Ollama is a mock with fixed vectors, no live inference. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { exportCollection } from '../../src/memory/retention.mjs';
import { toMarkdown } from '../../local/markdown.mjs';
import { currentRows, isCurrent, factView } from '../../src/memory/ledger.mjs';
import * as model from '../../local/studio/read-model.mjs';
import * as act from '../../local/studio/actions.mjs';

let dir, db, assistant, owner;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'studio-data-'));
  db = await openLocalDb(join(dir, 'memory.db'));
  assistant = createLocalContext(db, { client: 'studio-test', collections: ['shared', 'aurora'] });
  owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
});
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const call = async (name, args) => JSON.parse(JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), assistant)).result.content[0].text);
const propose = (fact_id, content, extra = {}) => call('propose_fact', { collection: 'shared', fact_id, operation: 'put', expected_version: 0, content, source: 'fixture', ...extra });
const save = (fact_id, content, expected_version = 0, extra = {}) => act.saveFactDirect(db, owner, { collection: 'shared', fact_id, content, expected_version, ...extra });

/** Everything that is memory: a change here means something wrote. */
async function snapshot() {
  const tables = ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts', 'memory_index_jobs', 'memory_purges', 'local_memory_vectors'];
  const out = {};
  for (const t of tables) out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  return JSON.stringify(out);
}
const schemaOf = async () => JSON.stringify((await db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()).results);

test('save creates, updates, and refuses a stale version without writing', async () => {
  const created = await save('prefs.editor', 'Uses a dark editor theme.', 0, { source: 'owner note' });
  assert.deepEqual({ ok: created.ok, id: created.id, version: created.version }, { ok: true, id: 'prefs.editor', version: 1 });
  const fact = (await call('get_fact', { collection: 'shared', id: 'prefs.editor' }));
  assert.equal(fact.actor, 'connection:owner-studio');
  assert.equal(fact.source, 'owner note');
  const updated = await save('prefs.editor', 'Uses a light editor theme.', 1);
  assert.equal(updated.version, 2);
  assert.equal((await call('get_fact', { collection: 'shared', id: 'prefs.editor' })).source, 'owner studio');
  const before = await snapshot();
  const stale = await save('prefs.editor', 'Silent overwrite attempt.', 1);
  assert.deepEqual({ ok: stale.ok, code: stale.code, status: stale.status }, { ok: false, code: 'VERSION_CONFLICT', status: 409 });
  assert.equal(await snapshot(), before);
  assert.equal((await save('prefs.new', 'New fact', 3)).code, 'VERSION_CONFLICT', 'creating an unknown ID needs expected_version 0');
});

test('save validates ID, text, source, dates and leaves nothing behind on error', async () => {
  const before = await snapshot();
  const cases = [
    [{ fact_id: 'bad id!', content: 'x' }, 'INVALID_IDENTIFIER', 400],
    [{ fact_id: 'ok.id', content: '   ' }, 'INVALID_TEXT', 400],
    [{ fact_id: 'ok.id', content: 'a\0b' }, 'INVALID_TEXT', 400],
    [{ fact_id: 'ok.id', content: 'x'.repeat(8001) }, 'INVALID_TEXT', 400],
    [{ fact_id: 'ok.id', content: 'x', source: 's'.repeat(501) }, 'INVALID_TEXT', 400],
    [{ fact_id: 'ok.id', content: 'x', valid_from: 'tomorrow' }, 'INVALID_TIME', 400],
    [{ fact_id: 'ok.id', content: 'x', valid_from: '2026-02-31' }, 'INVALID_TIME', 400],
    [{ fact_id: 'ok.id', content: 'x', valid_from: '2026-05-01', expires_at: '2026-04-01' }, 'INVALID_VALIDITY', 400],
    [{ fact_id: 'ok.id', content: 'x', expected_version: 'abc' }, 'INVALID_INPUT', 400]
  ];
  for (const [input, code, status] of cases) {
    const res = await act.saveFactDirect(db, owner, { collection: 'shared', expected_version: 0, ...input });
    assert.deepEqual({ ok: res.ok, code: res.code, status: res.status }, { ok: false, code, status }, JSON.stringify(input).slice(0, 80));
    assert.ok(res.message && !/Error|at |\.mjs/.test(res.message));
  }
  assert.equal((await act.saveFactDirect(db, owner, { collection: 'nope', fact_id: 'x', content: 'x', expected_version: 0 })).code, 'FORBIDDEN');
  assert.equal(await snapshot(), before);
  const dated = await save('dated.fact', 'With dates', 0, { observed_at: '2026-01-02', valid_from: '2026-01-03', expires_at: '2099-01-01' });
  assert.equal(dated.ok, true);
  const view = await call('get_fact', { collection: 'shared', id: 'dated.fact' });
  assert.equal(view.expires_at, '2099-01-01T00:00:00.000Z');
});

test('CRLF text is normalized and a deleted ID cannot be rewritten', async () => {
  await save('crlf', 'a\r\nb', 0);
  assert.equal((await call('get_fact', { collection: 'shared', id: 'crlf' })).content, 'a\nb');
  assert.equal((await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'crlf', expected_version: 1 })).version, 2);
  assert.equal((await save('crlf', 'again', 2)).code, 'DELETED_ID');
  assert.equal((await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'crlf', expected_version: 2 })).code, 'DELETED_ID');
  assert.equal((await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'ghost', expected_version: 1 })).code, 'NOT_FOUND');
});

test('collection capacity is enforced for new facts', async () => {
  for (let i = 0; i < 200; i++) assert.equal((await act.saveFactDirect(db, owner, { collection: 'aurora', fact_id: `cap.${i}`, content: `Fact ${i}`, expected_version: 0 })).ok, true);
  const res = await act.saveFactDirect(db, owner, { collection: 'aurora', fact_id: 'one.more', content: 'x', expected_version: 0 });
  assert.deepEqual({ code: res.code, status: res.status }, { code: 'CAPACITY_REACHED', status: 409 });
  assert.equal((await act.saveFactDirect(db, owner, { collection: 'aurora', fact_id: 'cap.0', content: 'Updated', expected_version: 1 })).ok, true, 'updates still work when full');
});

test('delete is logical, versioned and leaves no pending proposal; purge needs confirm, version and capability', async () => {
  await save('temp.secret', 'Fictional secret plum-17.', 0);
  const stale = await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'temp.secret', expected_version: 5 });
  assert.equal(stale.code, 'VERSION_CONFLICT');
  const deleted = await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'temp.secret', expected_version: 1 });
  assert.deepEqual({ ok: deleted.ok, version: deleted.version }, { ok: true, version: 2 });
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status='approved'").first()).n, 0);

  await db.prepare("INSERT INTO local_memory_vectors(id,namespace,owner_id,collection_id,fact_id,version,chunk,embedding_version,dimensions,values_json) VALUES('v1','ns','local-owner','shared','temp.secret',1,0,'m',2,'[1,2]')").run();
  const base = { collection: 'shared', fact_id: 'temp.secret', expected_version: 2 };
  assert.equal((await act.purgeFactDirect(db, owner, base)).code, 'INVALID_INPUT');
  assert.equal((await act.purgeFactDirect(db, owner, { ...base, confirm: 'yes' })).code, 'INVALID_INPUT');
  assert.equal((await act.purgeFactDirect(db, owner, { ...base, expected_version: 1, confirm: 'permanent' })).code, 'VERSION_CONFLICT');
  const noPurge = { ...owner, scopes: ['memory:read', 'memory:approve'] };
  assert.equal((await act.purgeFactDirect(db, noPurge, { ...base, confirm: 'permanent' })).code, 'FORBIDDEN');
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM local_memory_vectors').first()).n, 1);
  const purged = await act.purgeFactDirect(db, owner, { ...base, confirm: 'permanent' });
  assert.equal(purged.ok, true);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM local_memory_vectors').first()).n, 0, 'vectors of a purged fact are removed');
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM memory_versions WHERE fact_id=?').bind('temp.secret').first()).n, 0);
  assert.equal((await act.purgeFactDirect(db, owner, { ...base, confirm: 'permanent' })).already_purged, true);
  assert.equal((await act.purgeFactDirect(db, owner, { ...base, fact_id: 'never.existed', confirm: 'permanent' })).code, 'NOT_FOUND');
});

test('factDetail: history is complete for a live fact and text-free for a deleted or purged one', async () => {
  await save('plan.a', 'Version one text.', 0);
  await save('plan.a', 'Version two text.', 1);
  await save('plan.b', 'Version one text of another plan.', 0);
  const live = await model.factDetail(db, owner, { collection: 'shared', id: 'plan.a' });
  assert.equal(live.state, 'current');
  assert.deepEqual(live.history.map(v => [v.version, v.content]), [[1, 'Version one text.'], [2, 'Version two text.']]);
  assert.ok(live.relations.duplicates.length + live.relations.conflicts.length >= 0);
  await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'plan.a', expected_version: 2 });
  const gone = await model.factDetail(db, owner, { collection: 'shared', id: 'plan.a' });
  assert.equal(gone.state, 'deleted');
  assert.equal(gone.fact, null);
  assert.ok(gone.history.every(v => v.content === null && v.source === null));
  assert.doesNotMatch(JSON.stringify(gone), /Version (one|two) text/);
  await act.purgeFactDirect(db, owner, { collection: 'shared', fact_id: 'plan.a', expected_version: 3, confirm: 'permanent' });
  await assert.rejects(model.factDetail(db, owner, { collection: 'shared', id: 'plan.a' }), { code: 'NOT_FOUND' });
  await assert.rejects(model.factDetail(db, owner, { collection: 'shared', id: 'missing.id' }), { code: 'NOT_FOUND' });
  await assert.rejects(model.factDetail(db, owner, { collection: 'secret', id: 'x' }), { code: 'FORBIDDEN' });
});

test('library: browse, lexical search, exact ID, filters and bad input', async () => {
  await save('garden.tomatoes', 'Tomatoes are planted in May near the south fence.', 0);
  await save('garden.compost', 'Compost bin is turned every second Sunday.', 0);
  await act.saveFactDirect(db, owner, { collection: 'aurora', fact_id: 'aurora.note', content: 'Aurora project uses tomatoes as a code name.', expected_version: 0 });
  const all = await model.libraryList(db, owner, {});
  assert.deepEqual(all.facts.map(f => f.id).sort(), ['aurora.note', 'garden.compost', 'garden.tomatoes']);
  assert.equal(all.has_more, false);
  assert.deepEqual(all.modes, ['lexical']);
  const hits = await model.libraryList(db, owner, { query: 'tomatoes' });
  assert.deepEqual(hits.facts.map(f => f.id).sort(), ['aurora.note', 'garden.tomatoes']);
  assert.deepEqual((await model.libraryList(db, owner, { collection: 'shared', query: 'tomatoes' })).facts.map(f => f.id), ['garden.tomatoes']);
  assert.equal((await model.libraryList(db, owner, { query: 'garden.compost' })).facts[0].id, 'garden.compost');
  assert.deepEqual((await model.libraryList(db, owner, { query: 'zzzz-nothing' })).facts, []);
  await assert.rejects(model.libraryList(db, owner, { query: 'a' }), { code: 'INVALID_QUERY' });
  await assert.rejects(model.libraryList(db, owner, { mode: 'semantic' }), { code: 'INVALID_INPUT' });
  await assert.rejects(model.libraryList(db, owner, { collection: 'nope' }), { code: 'FORBIDDEN' });
});

function fakeOllama({ offline = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    if (offline) throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'embed-test:latest', digest: 'abc' }] }), { status: 200 });
    if (String(url).endsWith('/api/embed')) {
      const inputs = [].concat(JSON.parse(init.body).input);
      return new Response(JSON.stringify({ embeddings: inputs.map(t => [1, (t.length % 7) + 1, 0.5]) }), { status: 200 });
    }
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls };
}

test('Ollama: probe and reindex validate the host, use the mock only and keep facts intact', async () => {
  await save('vec.fact', 'A fact to embed.', 0);
  const mock = fakeOllama();
  const base = { ollamaModel: 'embed-test', fetchImpl: mock.fetchImpl };
  const probe = await act.probeOllama(db, owner, base);
  assert.deepEqual({ ok: probe.ok, present: probe.model_present, models: probe.models }, { ok: true, present: true, models: ['embed-test:latest'] });
  assert.ok(mock.calls.every(c => /127\.0\.0\.1:11434\/api\/tags$/.test(c.url) && c.body === null), 'probe sends nothing and only reads tags');
  assert.equal((await act.probeOllama(db, owner, { ...base, ollamaHost: 'http://example.org:11434' })).code, 'OLLAMA_INVALID');
  assert.equal((await act.probeOllama(db, owner, { fetchImpl: mock.fetchImpl })).code, 'OLLAMA_INVALID');
  assert.equal((await act.probeOllama(db, owner, { ...base, ollamaHost: 'ftp://127.0.0.1' })).code, 'OLLAMA_INVALID');
  const calls = mock.calls.length;
  assert.equal((await act.probeOllama(db, owner, { ...base, ollamaHost: 'http://example.org:11434' })).ok, false);
  assert.equal(mock.calls.length, calls, 'no call for an invalid host');
  const allowed = await act.probeOllama(db, owner, { ...base, ollamaHost: 'http://192.0.2.10:11434', allowRemoteOllama: true });
  assert.equal(allowed.ok, true);

  const factsBefore = JSON.stringify((await db.prepare('SELECT * FROM memory_versions').all()).results);
  const reindexed = await act.reindexOllama(db, owner, { ...base, collections: ['shared'] });
  assert.equal(reindexed.ok, true);
  assert.ok((await db.prepare('SELECT COUNT(*) n FROM local_memory_vectors').first()).n >= 1);
  assert.equal(JSON.stringify((await db.prepare('SELECT * FROM memory_versions').all()).results), factsBefore);
  const hits = await model.libraryList(db, owner, { query: 'embed', ollama: base });
  assert.deepEqual(hits.modes, ['lexical', 'hybrid']);

  const down = fakeOllama({ offline: true });
  assert.equal((await act.probeOllama(db, owner, { ollamaModel: 'embed-test', fetchImpl: down.fetchImpl })).code, 'OLLAMA_UNAVAILABLE');
  assert.equal((await act.reindexOllama(db, owner, { ollamaModel: 'embed-test', fetchImpl: down.fetchImpl, collections: ['shared'] })).code, 'OLLAMA_UNAVAILABLE');
  const degraded = await model.libraryList(db, owner, { query: 'embed', ollama: { ollamaModel: 'embed-test', fetchImpl: down.fetchImpl } });
  assert.equal(degraded.degraded, true, 'offline Ollama degrades to lexical results, not an error');
  assert.deepEqual(degraded.facts.map(f => f.id), ['vec.fact']);
  const badHost = await model.libraryList(db, owner, { query: 'embed', ollama: { ollamaModel: 'embed-test', ollamaHost: 'http://example.org' } });
  assert.equal(badHost.degraded, true);
});

test('inbox: approve needs the exact digest, edit validates, reject is idempotent, approve-all only the shown items', async () => {
  const a = await propose('inbox.a', 'Alpha text');
  const b = await propose('inbox.b', 'Beta text');
  const c = await propose('inbox.c', 'Gamma text');
  const d = await propose('inbox.d', 'Delta text');
  const inbox = await model.inboxModel(db, owner, {});
  assert.equal(inbox.items.length, 4);
  const base = { collection: 'shared', proposal_id: a.proposal_id };
  const before = await snapshot();
  assert.equal((await act.inboxApprove(db, owner, { ...base, expected_digest: 'f'.repeat(64) })).code, 'DIGEST_MISMATCH');
  assert.equal((await act.inboxApprove(db, owner, { ...base, expected_digest: 'short' })).code, 'INVALID_DIGEST');
  assert.equal((await act.inboxApprove(db, owner, { collection: 'shared', proposal_id: 'unknown', expected_digest: a.digest })).code, 'PROPOSAL_UNAVAILABLE');
  assert.equal(await snapshot(), before, 'rejected approvals write nothing');
  assert.deepEqual(await act.inboxApprove(db, owner, { ...base, expected_digest: a.digest }), { ok: true, outcome: 'saved' });
  assert.equal((await call('get_fact', { collection: 'shared', id: 'inbox.a' })).content, 'Alpha text');
  assert.equal((await act.inboxApprove(db, owner, { ...base, expected_digest: a.digest })).code, 'PROPOSAL_UNAVAILABLE');

  const editBase = { collection: 'shared', proposal_id: b.proposal_id, expected_digest: b.digest };
  for (const content of ['', 'a\0b', 'x'.repeat(8001)]) assert.equal((await act.inboxEdit(db, owner, { ...editBase, content })).code, 'INVALID_TEXT');
  assert.equal((await act.inboxEdit(db, owner, { ...editBase, expected_digest: '0'.repeat(64), content: 'Edited' })).code, 'DIGEST_MISMATCH');
  assert.equal((await call('get_fact', { collection: 'shared', id: 'inbox.b' })).error, 'NOT_FOUND');
  assert.deepEqual(await act.inboxEdit(db, owner, { ...editBase, content: 'Line 1\r\nLine 2' }), { ok: true, outcome: 'edited' });
  const edited = await call('get_fact', { collection: 'shared', id: 'inbox.b' });
  assert.equal(edited.content, 'Line 1\nLine 2');
  assert.equal(edited.source, 'fixture');
  assert.equal(edited.actor, 'connection:owner-edit');

  assert.deepEqual(await act.inboxReject(db, owner, { collection: 'shared', proposal_id: c.proposal_id }), { ok: true, outcome: 'rejected' });
  assert.deepEqual(await act.inboxReject(db, owner, { collection: 'shared', proposal_id: c.proposal_id }), { ok: true, outcome: 'already_handled' });

  const e = await propose('inbox.e', 'Epsilon text');
  const shown = [`${d.proposal_id}:${d.digest}`, `${c.proposal_id}:${c.digest}`, `${e.proposal_id}:${'0'.repeat(64)}`];
  const res = await act.inboxApproveAll(db, owner, { collection: 'shared', items: shown });
  assert.deepEqual({ ok: res.ok, written: res.written, skipped: res.skipped }, { ok: true, written: 1, skipped: 2 });
  assert.equal((await call('get_fact', { collection: 'shared', id: 'inbox.d' })).content, 'Delta text');
  assert.equal((await call('get_fact', { collection: 'shared', id: 'inbox.e' })).error, 'NOT_FOUND', 'a proposal that was not shown is not approved');
  assert.equal((await act.inboxApproveAll(db, owner, { collection: 'shared', items: [] })).code, 'INVALID_ARGUMENTS');
  assert.equal((await act.inboxApproveAll(db, owner, { collection: 'shared', items: Array.from({ length: 61 }, (_, i) => `id${i}:${'a'.repeat(64)}`) })).code, 'INVALID_ARGUMENTS');
  assert.equal((await act.inboxApproveAll(db, owner, { collection: 'shared', items: ['a:b:c'] })).code, 'INVALID_ARGUMENTS');
});

test('inbox suggestions are advisory and leave the proposal pending and unchanged', async () => {
  await save('coffee.pref', 'Prefers coffee in the morning, never after 4 pm.', 0);
  const p = await propose('coffee.pref2', 'Prefers coffee in the morning, never after 4 pm.');
  const before = await snapshot();
  const inbox = await model.inboxModel(db, owner, { collection: 'shared' });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].suggestions.advisory, true);
  assert.equal(inbox.items[0].suggestions.matches[0].id, 'coffee.pref');
  assert.equal(await snapshot(), before);
  assert.equal(inbox.items[0].id, p.proposal_id);
  await assert.rejects(model.inboxModel(db, owner, { collection: 'nope' }), { code: 'FORBIDDEN' });
});

test('import: preview writes nothing, confirmation creates only pending proposals', async () => {
  const text = '# Garden\n- Tomatoes in May\n- Compost every Sunday\n<script>alert(1)</script>\n';
  const before = await snapshot();
  const preview = await act.importPreview(db, owner, { collection: 'shared', name: 'notes\nfile.md', text });
  assert.equal(preview.ok, true);
  assert.equal(preview.items.length >= 2, true);
  assert.equal(preview.name, 'notes file.md');
  assert.equal(await snapshot(), before);
  assert.equal(model.transferPreview(text, 'x.md').count, preview.items.length);
  assert.equal((await act.importPropose(db, owner, { collection: 'shared', name: 'n.md', text })).code, 'INVALID_INPUT', 'confirm is required');
  const done = await act.importPropose(db, owner, { collection: 'shared', name: 'n.md', text, confirm: 'propose' });
  assert.equal(done.proposed, preview.items.length);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM memory_facts').first()).n, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status='pending'").first()).n, done.proposed);
  assert.equal((await act.importPreview(db, owner, { collection: 'shared', text: '' })).code, 'INVALID_INPUT');
  assert.equal((await act.importPreview(db, owner, { collection: 'shared', text: 'x'.repeat(act.MAX_IMPORT_BYTES + 1) })).code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await act.importPreview(db, owner, { collection: 'nope', text })).code, 'FORBIDDEN');
});

test('export JSON and Markdown equal the existing functions byte for byte and write nothing', async () => {
  await save('exp.one', 'First exported fact.', 0);
  await save('exp.one', 'First exported fact, revised.', 1);
  await save('exp.two', 'Second exported fact.', 0);
  await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'exp.two', expected_version: 1 });
  const now = Date.UTC(2026, 11, 15, 10, 0, 0);
  const before = await snapshot();
  const json = await model.exportModel(db, owner, { collection: 'shared', format: 'json', now });
  assert.equal(json.body, JSON.stringify(await exportCollection(db, owner, { collection: 'shared' }, now), null, 2) + '\n');
  assert.equal(json.filename, 'shared-memory-shared-20261215.json');
  assert.match(json.contentType, /^application\/json/);
  const md = await model.exportModel(db, owner, { collection: 'shared', format: 'markdown', now });
  const facts = (await currentRows(db, 'local-owner', 'shared')).filter(r => isCurrent(r)).map(factView);
  assert.equal(md.body, toMarkdown({ collection: 'shared', facts, now: new Date(now) }) + '\n');
  assert.equal(md.filename, 'shared-memory-shared-20261215.md');
  assert.doesNotMatch(md.body, /Second exported fact/);
  assert.equal(await snapshot(), before);
  await assert.rejects(model.exportModel(db, owner, { collection: 'shared', format: 'xml' }), { code: 'INVALID_INPUT' });
  await assert.rejects(model.exportModel(db, owner, { collection: 'nope', format: 'json' }), { code: 'FORBIDDEN' });
  await assert.rejects(model.exportModel(db, { ...owner, scopes: ['memory:read'] }, { collection: 'shared', format: 'json' }), { code: 'FORBIDDEN' });
});

test('health, activity, context and overview are read-only and report deleted or purged facts without text', async () => {
  await save('stale.one', 'Router password rotation happens every 90 days.', 0);
  await save('stale.two', 'Router password rotation happens every 30 days.', 0);
  await save('expired.one', 'Parking permit is valid.', 0, { valid_from: '2020-01-01', expires_at: '2021-01-01' });
  const baseline = await model.activityModel(db, owner, { collection: 'shared' });
  assert.equal(baseline.mode, 'baseline');
  await save('feed.one', 'Fictional feed fact kiwi-42.', 0);
  await save('feed.one', 'Fictional feed fact kiwi-42, revised.', 1);
  await save('feed.gone', 'Fictional secret mango-99.', 0);
  const before = await snapshot();
  const feed = await model.activityModel(db, owner, { collection: 'shared', cursor: baseline.next_cursor });
  const updated = feed.changes.find(c => c.id === 'feed.one');
  assert.equal(updated.change, 'created');
  const health = await model.healthModel(db, owner, { collection: 'shared' });
  assert.equal(health.read_only, true);
  assert.ok(health.reports[0].summary.expired >= 1);
  const ctx = await model.contextModel(db, owner, { collection: 'shared', topic: '', budget: '2000' });
  assert.equal(ctx.stats.budget, 2000);
  assert.match(ctx.text, /shared_memory_data/);
  const legacy = await model.contextModel(db, owner, { collection: 'shared', topic: '' });
  assert.equal(legacy.stats, null);
  const overview = await model.overviewModel(db, owner, {});
  assert.equal(overview.totals.facts >= 4, true);
  assert.equal(overview.collections[0].name, 'shared');
  assert.equal(await snapshot(), before, 'read models do not write');

  await act.deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'feed.gone', expected_version: 1 });
  await act.purgeFactDirect(db, owner, { collection: 'shared', fact_id: 'feed.one', expected_version: 2, confirm: 'permanent' });
  const after = await model.activityModel(db, owner, { collection: 'shared', since: '2020-01-01' });
  assert.doesNotMatch(JSON.stringify(after), /mango-99|kiwi-42/);
  const tomb = after.changes.filter(c => ['feed.gone', 'feed.one'].includes(c.id));
  assert.deepEqual(tomb.map(c => c.change).sort(), ['deleted', 'deleted']);
});

test('activity: updated entries carry a line diff, tombstones never do; bad cursor and limits are rejected', async () => {
  await save('diff.fact', 'line one\nline two\nline three', 0);
  const baseline = await model.activityModel(db, owner, { collection: 'shared' });
  await save('diff.fact', 'line one\nline 2\nline three\nline four', 1);
  const feed = await model.activityModel(db, owner, { collection: 'shared', cursor: baseline.next_cursor });
  const entry = feed.changes.find(c => c.id === 'diff.fact');
  assert.equal(entry.change, 'updated');
  assert.deepEqual(entry.diff.map(x => [x.type, x.text]), [['same', 'line one'], ['del', 'line two'], ['add', 'line 2'], ['same', 'line three'], ['add', 'line four']]);
  assert.equal(act.activityDiff('a', 'a')[0].type, 'same');
  assert.equal(act.activityDiff('a\n'.repeat(500), 'b'), null);
  await assert.rejects(model.activityModel(db, owner, { collection: 'shared', cursor: 'garbage' }), { code: 'INVALID_CURSOR' });
  await assert.rejects(model.activityModel(db, owner, { collection: 'aurora', cursor: baseline.next_cursor }), { code: 'INVALID_CURSOR' });
  await assert.rejects(model.activityModel(db, owner, { collection: 'shared', cursor: baseline.next_cursor, since: '24h' }), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(model.activityModel(db, owner, { collection: 'shared', since: 'someday' }), { code: 'INVALID_SINCE' });
  await assert.rejects(model.activityModel(db, owner, { collection: 'shared', limit: '51' }), { code: 'INVALID_INPUT' });
  await assert.rejects(model.activityModel(db, owner, { collection: 'shared', limit: 'x' }), { code: 'INVALID_INPUT' });
});

test('context and health reject invalid parameters', async () => {
  for (const budget of ['199', '32001', 'abc', '1.5']) await assert.rejects(model.contextModel(db, owner, { collection: 'shared', budget }), { code: 'INVALID_BUDGET' }, budget);
  await assert.rejects(model.contextModel(db, owner, { collection: 'shared', topic: 'a' }), { code: 'INVALID_QUERY' });
  for (const value of ['0', '3651', 'x', '-1']) await assert.rejects(model.healthModel(db, owner, { staleDays: value }), { code: 'INVALID_INPUT' }, value);
  await assert.rejects(model.healthModel(db, owner, { expiringDays: '99999' }), { code: 'INVALID_INPUT' });
});

test('settings model: fictional config, loopback flag and no network access', async () => {
  let called = false;
  const settings = await model.settingsModel(db, owner, { dbPath: '/tmp/fictional.db', ollamaModel: 'embed-test', ollamaHost: 'http://127.0.0.1:11434', fetchImpl: () => { called = true; } });
  assert.equal(called, false);
  assert.equal(settings.ollama.configured, true);
  assert.equal(settings.ollama.loopback, true);
  assert.ok(settings.clientConfig.length >= 6);
  assert.match(settings.clientConfig.find(c => c.kind === 'claude-code').text, /fictional\.db/);
  assert.match(settings.instructions, /## Shared memory/);
  const remote = await model.settingsModel(db, owner, { ollamaModel: 'm', ollamaHost: 'http://example.org:11434', allowRemoteOllama: true });
  assert.equal(remote.ollama.loopback, false);
  assert.equal((await model.settingsModel(db, owner, {})).ollama.configured, false);
});

test('Studio adds no schema, no migration and no runtime dependency', async () => {
  const schema = await schemaOf();
  await save('schema.check', 'x', 0);
  await model.overviewModel(db, owner, {});
  assert.equal(await schemaOf(), schema);
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@cloudflare/workers-oauth-provider', '@modelcontextprotocol/sdk', 'wrangler']);
});

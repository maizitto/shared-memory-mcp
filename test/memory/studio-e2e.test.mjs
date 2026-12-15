/**
 * Memory Studio end to end over real HTTP: an ephemeral server on a temporary SQLite file, driven with Node's fetch and a cookie jar.
 * This is HTTP black-box testing, not a browser: layout, focus and clipboard behaviour are covered by static tests and manual checks.
 */
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine } from '../../local/runtime.mjs';
import { startStudioServer } from '../../local/studio-server.mjs';
import { pages, nav as registryNav } from '../../local/studio/pages/index.mjs';
import { NAV } from '../../local/studio/layout.mjs';

const SECRET_DELETED = 'plum-17-deleted-secret';
const SECRET_PURGED = 'mango-99-purged-secret';

async function boot(dbPath, extra = {}) {
  const db = await openLocalDb(dbPath);
  const server = await startStudioServer(db, { dbPath, explicitCollections: ['shared'], collections: ['shared'], openBrowser: false, handleSigint: false, log: () => {}, idleMs: 120_000, ...extra });
  const bodies = [];
  let cookie = '';
  const send = async (path, init = {}) => {
    const res = await fetch(server.origin + path, { redirect: 'manual', ...init, headers: { ...(cookie && { cookie }), ...init.headers } });
    const copy = res.clone();
    const type = copy.headers.get('content-type') ?? '';
    if (/text|json|javascript|css/.test(type)) bodies.push({ path, type, status: res.status, text: await copy.text() });
    return res;
  };
  const post = (path, fields = {}, { items = [], csrf = server.app.csrf, headers = {} } = {}) => {
    const body = new URLSearchParams({ csrf, ...fields });
    for (const item of items) body.append('item', item);
    return send(path, { method: 'POST', headers: { origin: server.origin, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });
  };
  const open = async () => {
    const res = await send(new URL(server.openUrl).pathname);
    assert.equal(res.status, 303);
    cookie = res.headers.get('set-cookie').split(';')[0];
    return res;
  };
  return { db, server, bodies, send, post, open, getCookie: () => cookie };
}

/** What an assistant process does: its own connection to the same file. */
async function assistant(dbPath) {
  const db = await openLocalDb(dbPath);
  const context = createLocalContext(db, { client: 'e2e-assistant', collections: ['shared'] });
  const call = async (name, args) => JSON.parse(JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)).result.content[0].text);
  return { db, call, propose: (fact_id, content, extra = {}) => call('propose_fact', { collection: 'shared', fact_id, operation: 'put', expected_version: 0, content, source: 'e2e fixture', ...extra }) };
}

const rawStatus = (server, cookie, headers) => new Promise((resolve, reject) => {
  const r = httpRequest({ host: '127.0.0.1', port: server.port, path: '/library', headers: { cookie, ...headers } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  r.on('error', reject);
  r.end();
});
const loc = res => new URL(res.headers.get('location'), 'http://127.0.0.1');
const hidden = (html, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
const cursorOf = html => /next cursor: ([A-Za-z0-9_-]+)</.exec(html)?.[1];

test('full owner journey over HTTP, restart and persistence, no leaks, no external URLs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-e2e-'));
  const dbPath = join(dir, 'memory.db');
  const ai = await assistant(dbPath);
  let s = await boot(dbPath);
  try {
    // Bootstrap: single use, then the session works.
    assert.equal((await s.send('/')).status, 403);
    await s.open();
    assert.equal((await s.send(new URL(s.server.openUrl).pathname)).status, 403, 'boot link is single-use');
    const overview = await (await s.send('/')).text();
    assert.match(overview, /Nothing here yet/);

    // Every section is reachable from the navigation.
    assert.deepEqual(registryNav.map(n => n.href), NAV.map(n => n.href), 'registry and layout agree');
    assert.deepEqual(pages.map(p => p.nav.id).filter((id, i, all) => all.indexOf(id) === i).sort(), NAV.map(n => n.id).sort());
    for (const { href, label } of NAV) {
      assert.ok(overview.includes(`<a href="${href}"`), label);
      assert.equal((await s.send(href)).status, 200, href);
    }
    assert.equal((await s.send('/settings/import')).status, 200);

    // An assistant proposes over MCP; Inbox shows it with advice and approval is digest-bound.
    await s.post('/library/save', { collection: 'shared', fact_id: 'coffee.pref', expected_version: '0', content: 'Prefers coffee in the morning, never after 4 pm.', source: 'e2e' });
    const dup = await ai.propose('coffee.copy', 'Prefers coffee in the morning, never after 4 pm.');
    const inbox = await (await s.send('/inbox')).text();
    assert.match(inbox, /coffee\.copy/);
    assert.match(inbox, /Advice, not a decision\./);
    assert.match(inbox, /coffee\.pref/);
    assert.equal((await s.post('/inbox/approve', { collection: 'shared', proposal_id: dup.proposal_id, expected_digest: 'e'.repeat(64) })).status, 409);
    const approved = await s.post('/inbox/approve', { collection: 'shared', proposal_id: dup.proposal_id, expected_digest: dup.digest });
    assert.equal(loc(approved).searchParams.get('notice'), 'approved');
    assert.equal((await ai.call('get_fact', { collection: 'shared', id: 'coffee.copy' })).content, 'Prefers coffee in the morning, never after 4 pm.');

    // Library: search, detail, history, create, edit, version conflict, delete, purge.
    assert.match(await (await s.send('/library?q=coffee')).text(), /coffee\.pref/);
    await s.post('/library/save', { collection: 'shared', fact_id: 'garden.note', expected_version: '0', content: 'Tomatoes in May.', source: 'e2e' });
    await s.post('/library/save', { collection: 'shared', fact_id: 'garden.note', expected_version: '1', content: 'Tomatoes in April.', source: 'e2e' });
    const detail = await (await s.send('/library/fact/shared/garden.note')).text();
    assert.match(detail, /Version 2 of 2/);
    assert.match(detail, /Tomatoes in May\./);
    const stale = await s.post('/library/save', { collection: 'shared', fact_id: 'garden.note', expected_version: '1', content: 'Stale edit.', source: 'e2e' });
    assert.equal(stale.status, 409);
    assert.equal((await ai.call('get_fact', { collection: 'shared', id: 'garden.note' })).content, 'Tomatoes in April.');

    const baseline = cursorOf(await (await s.send('/activity?collection=shared')).text());
    assert.ok(baseline);
    await s.post('/library/save', { collection: 'shared', fact_id: 'temp.deleted', expected_version: '0', content: `Fictional ${SECRET_DELETED}.`, source: 'e2e' });
    await s.post('/library/save', { collection: 'shared', fact_id: 'temp.purged', expected_version: '0', content: `Fictional ${SECRET_PURGED}.`, source: 'e2e' });
    const created = await (await s.send(`/activity?collection=shared&cursor=${baseline}`)).text();
    assert.match(created, /temp\.deleted/);
    assert.match(created, new RegExp(SECRET_DELETED), 'while the fact exists, its text is shown');
    const next = cursorOf(created);

    assert.equal((await s.post('/library/delete', { collection: 'shared', fact_id: 'temp.deleted', expected_version: '1' })).status, 400, 'delete needs confirmation');
    assert.equal(loc(await s.post('/library/delete', { collection: 'shared', fact_id: 'temp.deleted', expected_version: '1', confirm: 'delete' })).searchParams.get('notice'), 'deleted');
    const feedAfterDelete = await (await s.send(`/activity?collection=shared&cursor=${next}`)).text();
    assert.match(feedAfterDelete, /Studio shows no text for it/);
    const preview = await s.post('/library/purge/preview', { collection: 'shared', fact_id: 'temp.purged', expected_version: '1' });
    assert.equal(preview.status, 200);
    assert.equal((await s.post('/library/purge/confirm', { collection: 'shared', fact_id: 'temp.purged', expected_version: '1' })).status, 400);
    assert.equal(loc(await s.post('/library/purge/confirm', { collection: 'shared', fact_id: 'temp.purged', expected_version: '1', confirm: 'permanent' })).searchParams.get('notice'), 'purged');
    assert.equal((await s.send('/library/fact/shared/temp.purged')).status, 404);

    const afterErase = s.bodies.length, firstBodies = s.bodies;

    // Health, Context, Settings.
    assert.match(await (await s.send('/health')).text(), /Read-only/);
    const ctx = await (await s.send('/context?collection=shared&topic=&budget=2000')).text();
    assert.match(ctx, /data-copy-target="context-text"/);
    assert.match(ctx, /Prefers coffee in the morning/);
    assert.match(await (await s.send('/settings')).text(), /Not configured/);

    // Import: preview writes nothing; confirmation creates proposals; they land in the Inbox.
    const md = '# Notes\n- Fictional import line alpha\n- Fictional import line beta\n';
    const factsBefore = (await s.db.prepare('SELECT COUNT(*) n FROM memory_facts').first()).n;
    const pv = await s.post('/settings/import/preview', { collection: 'shared', name: 'notes.md', text: md });
    assert.match(await pv.text(), /Preview: 2 proposal\(s\)/);
    assert.equal((await s.db.prepare('SELECT COUNT(*) n FROM memory_facts').first()).n, factsBefore);
    const imported = await s.post('/settings/import', { collection: 'shared', name: 'notes.md', text: md, confirm: 'propose' });
    assert.equal(loc(imported).pathname, '/inbox');
    assert.match(await (await s.send('/inbox?notice=imported&proposed=2&already_known=0&skipped=0')).text(), /Fictional import line alpha/);
    assert.equal((await s.db.prepare('SELECT COUNT(*) n FROM memory_facts').first()).n, factsBefore, 'import approved nothing');

    // Export.
    const json = await s.send('/settings/export?collection=shared&format=json');
    assert.match(json.headers.get('content-disposition'), /^attachment;/);
    const jsonText = await json.text();
    assert.doesNotMatch(jsonText, new RegExp(SECRET_PURGED), 'an erased fact is gone from every export');
    assert.match(jsonText, new RegExp(SECRET_DELETED), 'JSON export keeps the history of a deleted fact by design');
    const mdOut = await (await s.send('/settings/export?collection=shared&format=markdown')).text();
    assert.doesNotMatch(mdOut, new RegExp(`${SECRET_DELETED}|${SECRET_PURGED}`));

    // Status codes.
    assert.equal((await s.send('/restore')).status, 404);
    assert.equal((await s.send('/cloud')).status, 404);
    assert.equal((await s.send('/api/facts')).status, 404);
    assert.equal((await s.send('/library/save')).status, 405);
    assert.equal((await s.post('/library/save', {}, { csrf: 'bad' })).status, 403);
    assert.equal((await s.send('/health?stale_days=0')).status, 400);
    assert.equal(await rawStatus(s.server, s.getCookie(), { host: 'evil.example' }), 403, 'Host override');
    assert.equal(await rawStatus(s.server, s.getCookie(), {}), 200);
    assert.equal((await s.send('/library/save', { method: 'POST', headers: { origin: s.server.origin, 'content-type': 'application/json' }, body: '{}' })).status, 415);
    const huge = await s.post('/settings/import/preview', { collection: 'shared', text: 'z'.repeat(1024 * 1024 + 100) }).catch(error => ({ status: 413, error }));
    assert.equal(huge.status, 413);

    // Close from the UI, then restart on the same file: data persist, a new session is required.
    const closing = await s.post('/close');
    assert.equal(closing.status, 200);
    await s.server.done;
    await assert.rejects(fetch(s.server.origin + '/'));
    s.db.close();
    s = await boot(dbPath);
    const leakChecked = () => [...firstBodies.slice(afterErase), ...s.bodies];
    assert.equal((await s.send('/')).status, 403, 'a new server needs a new boot link');
    await s.open();
    assert.match(await (await s.send('/library/fact/shared/garden.note')).text(), /Tomatoes in April\./);
    assert.match(await (await s.send('/library')).text(), /garden\.note/);

    // Whole-journey checks over everything the server sent as text.
    for (const { path, type, text } of [...firstBodies, ...s.bodies]) {
      if (/html/.test(type)) {
        // Displayed config snippets may mention URLs as text; nothing may be loaded or linked from another origin.
        assert.doesNotMatch(text, /\b(?:src|href|action|srcset|poster|data|formaction)=["'](?:https?:)?\/\/(?!127\.0\.0\.1)/i, `external resource in ${path}`);
        assert.doesNotMatch(text, /\sstyle=|\son[a-z]+=|<style|<script(?![^>]*\ssrc=)/, `inline code in ${path}`);
      }
      if (/css|javascript/.test(type)) assert.doesNotMatch(text, /https?:\/\//, path);
    }
    // After the delete and the erase, no page (HTML) shows the text of either fact, in the old or the restarted server.
    for (const { path, type, text } of leakChecked().filter(b => /html/.test(b.type))) {
      assert.doesNotMatch(text, new RegExp(SECRET_PURGED), `erased text in ${path}`);
    }
    for (const { path, text } of leakChecked().filter(b => /html/.test(b.type) && b.path !== '/settings/export')) assert.doesNotMatch(text, new RegExp(SECRET_DELETED), `deleted text in ${path}`);
  } finally {
    await s.server.close();
    s.db.close();
    ai.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unexpected failure is a generic 500 over real HTTP, and idle expiry closes the server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-e2e-500-'));
  const boom = { nav: { id: 'boom', label: 'Boom', href: '/boom', order: 99 }, mount(router) { router.get('/boom', async () => { throw new Error('SQLITE_CORRUPT in /private/path/memory.db'); }); } };
  const s = await boot(join(dir, 'memory.db'), { mountPages: [...pages, boom], idleMs: 400 });
  try {
    await s.open();
    const res = await s.send('/boom');
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.doesNotMatch(text, /SQLITE|private|memory\.db/);
    assert.match(text, /did not finish/);
    await s.server.done;
    await assert.rejects(fetch(s.server.origin + '/'));
  } finally { await s.server.close(); s.db.close(); await rm(dir, { recursive: true, force: true }); }
});

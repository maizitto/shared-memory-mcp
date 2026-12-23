/** Inbox: digest-bound approval, edit, reject, approve what is shown, advisory suggestions, escaping. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
beforeEach(async () => { t = await studio({ pages: [inbox] }); });
afterEach(async () => { await t.cleanup(); });

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const approve = (p, extra = {}) => t.post('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, ...extra });
const fact = id => t.call('get_fact', { collection: 'shared', id });

test('empty inbox shows a clear empty state', async () => {
  const html = await (await t.get('/inbox')).text();
  assert.match(html, /Nothing is waiting/);
  assert.match(html, /<h2>Waiting \(0\)<\/h2>/);
  assert.match(html, /aria-current="page">Inbox/);
});

test('a proposal is shown in full with its controls bound to the digest', async () => {
  const p = await t.propose('inbox.a', 'Alpha text', { source: 'chat with assistant', valid_from: '2020-03-10', expires_at: '2099-12-01' });
  const html = await (await t.get('/inbox')).text();
  assert.match(html, /<h3 id="p-[^"]+-h">inbox\.a<\/h3>/);
  assert.match(html, /Alpha text/);
  assert.match(html, /Proposed by<\/dt><dd>connection:studio-test/);
  assert.match(html, /Valid from<\/dt><dd><time datetime="2020-03-10T00:00:00\.000Z">2020-03-10 00:00 UTC<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd><time datetime="2099-12-01T00:00:00\.000Z">2099-12-01 00:00 UTC<\/time><\/dd>/);
  assert.match(html, new RegExp(`action="/inbox/approve">.*name="expected_digest" value="${p.digest}".*aria-describedby="p-${p.proposal_id}-h"`, 's'));
  assert.match(html, new RegExp(`action="/inbox/reject">.*aria-describedby="p-${p.proposal_id}-h"`, 's'));
  assert.match(html, /action="\/inbox\/edit"/);
  assert.match(html, /maxlength="8000"/);
  assert.match(html, /<span class="status-pill pill-pending">pending/);
  assert.ok(html.includes(new Date(p.expires_at_ms).toISOString()));
});

test('approve saves with the right digest; a wrong digest is 409 and writes nothing; replay is refused', async () => {
  const p = await t.propose('inbox.a', 'Alpha text');
  const before = await t.snapshot();
  const wrong = await approve(p, { expected_digest: 'f'.repeat(64) });
  assert.equal(wrong.status, 409);
  assert.match(await wrong.text(), /changed or is no longer available/);
  assert.equal((await approve(p, { expected_digest: 'bad' })).status, 400);
  assert.equal(await t.snapshot(), before);
  const ok = await approve(p);
  assert.equal(ok.status, 303);
  assert.equal(location(ok).pathname, '/inbox');
  assert.equal(location(ok).searchParams.get('notice'), 'approved');
  assert.equal((await fact('inbox.a')).content, 'Alpha text');
  assert.match(await (await t.get('/inbox?notice=approved')).text(), /Proposal approved and saved\./);
  assert.equal((await approve(p)).status, 409, 'the same proposal cannot be approved twice');
  assert.equal((await t.post('/inbox/approve', { collection: 'nope', proposal_id: p.proposal_id, expected_digest: p.digest })).status, 403);
});

test('edit validates text, needs the digest, saves the edited text and keeps source and dates', async () => {
  const p = await t.propose('inbox.b', 'Beta text', { source: 'notes.md', valid_from: '2020-03-10' });
  const base = { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest };
  for (const content of ['', '   ', 'a\0b', 'x'.repeat(8001)]) {
    const res = await t.post('/inbox/edit', { ...base, content });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /proposal is unchanged and still waiting/);
  }
  assert.equal((await t.post('/inbox/edit', { ...base, expected_digest: '0'.repeat(64), content: 'Edited' })).status, 409);
  assert.equal((await fact('inbox.b')).error, 'NOT_FOUND');
  const ok = await t.post('/inbox/edit', { ...base, content: 'Line 1\r\nLine 2' });
  assert.equal(location(ok).searchParams.get('notice'), 'edited');
  const saved = await fact('inbox.b');
  assert.deepEqual([saved.content, saved.source, saved.valid_from.slice(0, 10), saved.actor], ['Line 1\nLine 2', 'notes.md', '2020-03-10', 'connection:owner-edit']);
  assert.doesNotMatch(await (await t.get('/inbox')).text(), /Beta text/, 'the original proposal is gone');
});

test('reject removes the proposal and is idempotent', async () => {
  const p = await t.propose('inbox.c', 'Gamma text');
  const first = await t.post('/inbox/reject', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(location(first).searchParams.get('notice'), 'rejected');
  const again = await t.post('/inbox/reject', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(again.status, 303);
  assert.equal(location(again).searchParams.get('notice'), 'already_handled');
  assert.equal((await fact('inbox.c')).error, 'NOT_FOUND');
});

test('approve-all approves only the items that were shown and skips stale or unknown ones', async () => {
  const [a, b, c] = [await t.propose('bulk.a', 'A'), await t.propose('bulk.b', 'B'), await t.propose('bulk.c', 'C')];
  const html = await (await t.get('/inbox')).text();
  assert.equal([...html.matchAll(/name="item" value="/g)].length, 3);
  assert.match(html, /Approve the 3 shown in shared/);
  const shown = [`${a.proposal_id}:${a.digest}`, `${b.proposal_id}:${'0'.repeat(64)}`, `${'x'.repeat(8)}:${c.digest}`];
  const res = await t.post('/inbox/approve-all', { collection: 'shared' }, { items: shown });
  assert.equal(res.status, 303);
  const url = location(res);
  assert.deepEqual([url.searchParams.get('notice'), url.searchParams.get('written'), url.searchParams.get('skipped')], ['bulk', '1', '2']);
  assert.match(await (await t.get(url.pathname + url.search)).text(), /Saved 1, approved but not written 0, skipped 2\./);
  assert.equal((await fact('bulk.a')).content, 'A');
  assert.equal((await fact('bulk.b')).error, 'NOT_FOUND');
  assert.equal((await fact('bulk.c')).error, 'NOT_FOUND', 'not shown means not approved');
  assert.equal((await t.post('/inbox/approve-all', { collection: 'shared' }, { items: [] })).status, 400);
  assert.equal((await t.post('/inbox/approve-all', { collection: 'shared' }, { items: Array.from({ length: 61 }, (_, i) => `i${i}:${'a'.repeat(64)}`) })).status, 400);
  assert.equal((await t.post('/inbox/approve-all', { collection: 'shared' }, { items: ['junk'] })).status, 400);
});

test('a proposal that cannot be applied is flagged and cannot be approved or edited', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'moving', content: 'v1', expected_version: 0 });
  const p = await t.propose('moving', 'Competing', { expected_version: 1 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'moving', content: 'v2', expected_version: 1 });
  const html = await (await t.get('/inbox')).text();
  assert.match(html, /cannot apply/);
  assert.match(html, /starts from version 1, but the current version is 2/);
  assert.doesNotMatch(html, /action="\/inbox\/approve"/);
  assert.doesNotMatch(html, /Approve the/);
  assert.equal((await approve(p)).status, 409);
  assert.equal((await t.post('/inbox/edit', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, content: 'x' })).status, 409);
  assert.equal((await t.post('/inbox/reject', { collection: 'shared', proposal_id: p.proposal_id })).status, 303);
});

test('suggestions are advisory: they show similar facts and leave the proposal pending and unchanged', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'coffee.pref', content: 'Prefers coffee in the morning, never after 4 pm.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'pw.a', content: 'Router password rotation happens every 90 days.', expected_version: 0 });
  await t.propose('coffee.copy', 'Prefers coffee in the morning, never after 4 pm.');
  await t.propose('pw.b', 'Router password rotation happens every 30 days.');
  const before = await t.snapshot();
  const html = await (await t.get('/inbox')).text();
  assert.match(html, /Advice, not a decision\./);
  assert.match(html, /<ul class="content-list">/);
  assert.match(html, /identical/);
  assert.match(html, /<a href="\/library\/fact\/shared\/coffee\.pref">coffee\.pref<\/a>/);
  assert.match(html, /possible conflict/);
  assert.match(html, /different values \(90 vs 30\)|different values/);
  assert.match(html, /\(v1, similarity [0-9.]+\)/);
  assert.match(html, /nothing was merged or approved/i);
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.db.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status='pending'").first()).n, 2);
  const itHtml = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(itHtml, /\(v1, somiglianza [0-9.]+\)/);
});

test('deletion proposal shows danger pill, danger approve button and aria-describedby in both languages', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.one', content: 'Fictional fact to delete.', expected_version: 0 });
  const p = await t.call('propose_fact', { collection: 'shared', fact_id: 'del.one', operation: 'delete', expected_version: 1 });
  const id = `p-${p.proposal_id}`;
  const en = await (await t.get('/inbox')).text();
  assert.match(en, new RegExp(`<div class="panel-head"><h3 id="${id}-h">del\\.one</h3><span><span class="status-pill pill-pending">pending</span> <span class="status-pill pill-danger">deletion</span></span></div>`));
  assert.match(en, new RegExp(`<button class="button button-danger" aria-describedby="${id}-h">Approve deletion</button>`));
  assert.match(en, new RegExp(`<button class="button button-outline" aria-describedby="${id}-h">Reject</button>`));
  assert.doesNotMatch(en, /Approve and save/);
  const it = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(it, new RegExp(`<div class="panel-head"><h3 id="${id}-h">del\\.one</h3><span><span class="status-pill pill-pending">in attesa</span> <span class="status-pill pill-danger">eliminazione</span></span></div>`));
  assert.match(it, new RegExp(`<button class="button button-danger" aria-describedby="${id}-h">Approva eliminazione</button>`));
});

test('bulk approve button warns about deletions with singular/plural wording in both languages', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.a', content: 'First fact.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.b', content: 'Second fact.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.blocked', content: 'Moved fact.', expected_version: 0 });
  await t.propose('keep.one', 'Keep me.');
  await t.call('propose_fact', { collection: 'shared', fact_id: 'del.a', operation: 'delete', expected_version: 1 });
  await t.call('propose_fact', { collection: 'shared', fact_id: 'del.blocked', operation: 'delete', expected_version: 1 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.blocked', content: 'Moved v2.', expected_version: 1 });
  const en1 = await (await t.get('/inbox')).text();
  const it1 = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(en1, /Approve the 2 shown in shared, including 1 deletion</);
  assert.match(it1, /Approva le 2 mostrate in shared, inclusa 1 eliminazione</);

  await t.call('propose_fact', { collection: 'shared', fact_id: 'del.b', operation: 'delete', expected_version: 1 });
  const en2 = await (await t.get('/inbox')).text();
  const it2 = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(en2, /Approve the 3 shown in shared, including 2 deletions</);
  assert.match(it2, /Approva le 3 mostrate in shared, incluse 2 eliminazioni</);
});

test('inbox metadata uses exact timestamps for validity dates and keeps No expiry', async () => {
  await t.propose('ts.exact', 'Exact dates', { valid_from: '2020-03-10T01:02:03Z', expires_at: '2099-12-01T04:05:06.789Z' });
  await t.propose('ts.none', 'No expiry fact', { valid_from: '2020-03-10T00:00:00.000Z' });
  const html = await (await t.get('/inbox')).text();
  assert.match(html, /Valid from<\/dt><dd><time datetime="2020-03-10T01:02:03\.000Z">2020-03-10T01:02:03\.000Z<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd><time datetime="2099-12-01T04:05:06\.789Z">2099-12-01T04:05:06\.789Z<\/time><\/dd>/);
  assert.match(html, /Valid from<\/dt><dd><time datetime="2020-03-10T00:00:00\.000Z">2020-03-10 00:00 UTC<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd>No expiry<\/dd>/);
});

test('collection filter, hostile text everywhere, and no destructive shortcut markup', async () => {
  await t.propose('xss.p', XSS, { source: XSS });
  await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.one', operation: 'put', expected_version: 0, content: 'Aurora proposal', source: 's' });
  const all = await (await t.get('/inbox')).text();
  assertNoRawXss(assert, all);
  assert.match(all, /Aurora proposal/);
  const only = await (await t.get('/inbox?collection=aurora')).text();
  assert.match(only, /Aurora proposal/);
  assert.doesNotMatch(only, /alert\(1\)/);
  assert.equal((await t.get('/inbox?collection=nope')).status, 200, 'an unknown filter value is ignored');
  assert.doesNotMatch(all, /data-shortcut|accesskey|onkeydown|autofocus/i);
  assert.match(all, /<textarea[^>]*maxlength="8000"[^>]*>&#60;script&#62;/);
});

test('methods: GET on actions is 405 and CSRF is required', async () => {
  for (const path of ['/inbox/approve', '/inbox/edit', '/inbox/reject', '/inbox/approve-all']) {
    assert.equal((await t.get(path)).status, 405, path);
    assert.equal((await t.post(path, {}, { csrf: 'bad' })).status, 403, path);
  }
  assert.equal((await t.post('/inbox', {})).status, 405);
});

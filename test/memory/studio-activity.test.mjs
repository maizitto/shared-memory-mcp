/** Activity page: baseline, created/updated with diff, tombstones without text, cursors, escaping. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS, location } from './studio-testkit.mjs';
import * as activity from '../../local/studio/pages/activity.mjs';
import { saveFactDirect, deleteFactDirect, purgeFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
beforeEach(async () => { t = await studio({ pages: [activity] }); });
afterEach(async () => { await t.cleanup(); });
const save = (id, content, expected_version = 0, extra = {}) => saveFactDirect(t.db, owner, { collection: 'shared', fact_id: id, content, expected_version, ...extra });
const cursorOf = html => /next cursor: ([A-Za-z0-9_-]+)</.exec(html)[1];

test('first visit is a baseline with an explanation and the non-audit banner', async () => {
  await save('seed.fact', 'Existing before the baseline.');
  const html = await (await t.get('/activity')).text();
  assert.match(html, /Activity is a change feed, not an audit log\./);
  assert.match(html, /does not survive a restore/);
  assert.match(html, /<h2 id="base-h">Baseline<\/h2>/);
  assert.doesNotMatch(html, /Existing before the baseline/);
  assert.match(html, /Show changes from this point/);
  assert.match(html, /<label for="since">Since<\/label>/);
});

test('baseline -> created -> updated with diff -> deleted without text -> erased without text', async () => {
  const baseline = cursorOf(await (await t.get('/activity')).text());
  await save('feed.one', 'line one\nline two\nSECRET-kiwi-42');
  await save('feed.gone', 'Fictional secret mango-99.');
  let html = await (await t.get('/activity?collection=shared&cursor=' + baseline)).text();
  assert.match(html, /Changes since the cursor \(2\)/);
  assert.match(html, /feed\.one/);
  assert.match(html, /<span class="status-pill pill-current">created/);
  assert.match(html, /mango-99/);
  const cursor1 = cursorOf(html);

  await save('feed.one', 'line one\nline 2\nSECRET-kiwi-42', 1);
  html = await (await t.get('/activity?collection=shared&cursor=' + cursor1)).text();
  assert.match(html, /Changes since the cursor \(1\)/);
  assert.match(html, /<span class="status-pill pill-pending">updated/);
  assert.match(html, /Changes from the previous version/);
  assert.match(html, /<li class="diff-del"><span class="visually-hidden">Removed: <\/span><span aria-hidden="true">− <\/span>line two<\/li>/);
  assert.match(html, /<li class="diff-add">.*line 2<\/li>/);
  const cursor2 = cursorOf(html);

  await deleteFactDirect(t.db, owner, { collection: 'shared', fact_id: 'feed.gone', expected_version: 1 });
  html = await (await t.get('/activity?collection=shared&cursor=' + cursor2)).text();
  assert.match(html, /<span class="status-pill pill-deleted">deleted/);
  assert.match(html, /Studio shows no text for it/);
  assert.doesNotMatch(html, /mango-99/);
  assert.doesNotMatch(html, /Changes from the previous version/);
  const cursor3 = cursorOf(html);

  await purgeFactDirect(t.db, owner, { collection: 'shared', fact_id: 'feed.one', expected_version: 2, confirm: 'permanent' });
  html = await (await t.get('/activity?collection=shared&cursor=' + cursor3)).text();
  assert.match(html, /Deleted or erased/);
  assert.doesNotMatch(html, /SECRET-kiwi-42|line two|line 2/);
  const all = await (await t.get('/activity?since=2020-01-01')).text();
  assert.doesNotMatch(all, /SECRET-kiwi-42|mango-99/, 'the secret strings appear nowhere in the feed');
});

test('pagination follows next cursors without losing entries; since works across pages', async () => {
  for (let i = 0; i < 5; i++) await save(`page.${i}`, `Paged fact number ${i}.`);
  const seen = new Set();
  let path = '/activity?collection=shared&since=2020-01-01&limit=2';
  for (let guard = 0; guard < 6; guard++) {
    const html = await (await t.get(path)).text();
    for (const m of html.matchAll(/href="\/library\/fact\/shared\/(page\.\d)"/g)) seen.add(m[1]);
    const next = /href="(\/activity\?[^"]*cursor=[^"]*)"[^>]*>(Next page|Keep this point)/.exec(html);
    if (!next || /Keep this point/.test(next[2])) break;
    path = next[1].replaceAll('&amp;', '&').replaceAll('&#38;', '&');
  }
  assert.equal(seen.size, 5);
});

test('invalid cursors, since, limits and collections are rejected with a message and a way out', async () => {
  const baseline = cursorOf(await (await t.get('/activity')).text());
  const bad = await t.get('/activity?cursor=garbage');
  assert.equal(bad.status, 400);
  const html = await bad.text();
  assert.match(html, /does not belong to this collection or ledger/);
  assert.match(html, /Start a new baseline/);
  assert.equal((await t.get(`/activity?collection=aurora&cursor=${baseline}`)).status, 400, 'a cursor from another collection');
  assert.equal((await t.get(`/activity?cursor=${baseline}&since=24h`)).status, 400);
  assert.equal((await t.get('/activity?since=someday')).status, 400);
  assert.equal((await t.get('/activity?limit=51')).status, 400);
  assert.equal((await t.get('/activity?limit=abc')).status, 400);
  assert.equal((await t.get('/activity?since=24h&since=7d')).status, 400);
  assert.equal((await t.get('/activity?collection=nope')).status, 200, 'unknown collection falls back to the first one');
});

test('hostile text is escaped in entries and diffs; GET and POST rules hold', async () => {
  const baseline = cursorOf(await (await t.get('/activity')).text());
  await save('xss.fact', XSS, 0, { source: XSS });
  await save('xss.fact', XSS + ' second', 1, { source: XSS });
  await save('xss.two', XSS);
  await save('xss.two', 'plain', 1);
  assertNoRawXss(assert, await (await t.get('/activity?cursor=' + baseline)).text());
  const before = await t.snapshot();
  await t.get('/activity?since=7d');
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.post('/activity', {})).status, 405);
  assert.equal(location(await t.post('/activity', {}, { csrf: 'x' })).pathname === '/activity', false);
});

test('Activity caveat moves details into a closed about-view disclosure in both languages', async () => {
  const enHtml = await (await t.get('/activity')).text();
  assert.match(enHtml, /<strong>Activity is a change feed, not an audit log\.<\/strong><\/p><details class="about-view"><summary>About this feed<\/summary><p>It is read from the ledger and proves nothing forensically:/);
  const itHtml = await (await t.get('/activity', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(itHtml, /<strong>Attività è un registro delle modifiche, non un audit\.<\/strong><\/p><details class="about-view"><summary>Informazioni su questo registro<\/summary><p>È letto dal registro e non prova nulla a livello forense:/);
});

test('activity metadata uses exact timestamps for validity dates and keeps No expiry', async () => {
  const baseline = cursorOf(await (await t.get('/activity')).text());
  await save('ts.exact', 'Exact validity', 0, { valid_from: '2026-06-02T04:05:06.250Z', expires_at: '2099-01-01T00:00:00.000Z' });
  await save('ts.none', 'No expiry fact', 0, { valid_from: '2026-06-02T00:00:00Z' });
  const html = await (await t.get('/activity?cursor=' + baseline)).text();
  assert.match(html, /Valid from<\/dt><dd><time datetime="2026-06-02T04:05:06\.250Z">2026-06-02T04:05:06\.250Z<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd><time datetime="2099-01-01T00:00:00\.000Z">2099-01-01 00:00 UTC<\/time><\/dd>/);
  assert.match(html, /Valid from<\/dt><dd><time datetime="2026-06-02T00:00:00\.000Z">2026-06-02 00:00 UTC<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd>No expiry<\/dd>/);
});

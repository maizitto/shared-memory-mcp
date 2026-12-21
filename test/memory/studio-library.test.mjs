/** Library: browse/search, create, edit with version check, history, delete, two-step purge. Hostile text is escaped. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';

let t;
beforeEach(async () => { t = await studio({ pages: [library] }); });
afterEach(async () => { await t.cleanup(); });

const hidden = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1];
const create = (fields = {}) => t.post('/library/save', { collection: 'shared', fact_id: 'garden.tomatoes', expected_version: '0', content: 'Tomatoes are planted in May.', source: 'owner note', ...fields });

test('empty library explains what to do; filters, landmarks and the search field are present', async () => {
  const res = await t.get('/library');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /No facts yet/);
  assert.match(html, /<form class="filters" method="get" action="\/library" role="search"/);
  assert.match(html, /<input type="search" id="q" name="q"[^>]* data-search/);
  assert.match(html, /<span class="select-wrap"><select id="filter-collection" name="collection"><option value="" selected>All collections<\/option>/);
  assert.match(html, /<svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false">/);
  assert.match(html, /<label for="new-content">Text<\/label>/);
  assert.match(html, /<h2>Add a fact<\/h2>/);
  assert.doesNotMatch(html, /name="mode"/, 'no mode choice without Ollama');
});

test('create, read, update and history end to end', async () => {
  const made = await create();
  assert.equal(made.status, 303);
  assert.equal(location(made).pathname, '/library/fact/shared/garden.tomatoes');
  assert.equal(location(made).searchParams.get('notice'), 'saved');
  const detail = await (await t.get('/library/fact/shared/garden.tomatoes?notice=saved')).text();
  assert.match(detail, /Fact saved\./);
  assert.match(detail, /Tomatoes are planted in May\./);
  assert.match(detail, /<h3>Version 1<\/h3>/);
  assert.equal(hidden(detail, 'expected_version'), '1');
  const list = await (await t.get('/library')).text();
  assert.match(list, /<a href="\/library\/fact\/shared\/garden\.tomatoes">garden\.tomatoes<\/a>/);

  const updated = await t.post('/library/save', { collection: 'shared', fact_id: 'garden.tomatoes', expected_version: '1', content: 'Tomatoes are planted in April.', source: 'owner note' });
  assert.equal(updated.status, 303);
  const after = await (await t.get('/library/fact/shared/garden.tomatoes')).text();
  assert.match(after, /Version 2 of 2/);
  assert.ok(after.indexOf('Version 2') < after.indexOf('Version 1'), 'history is newest first');
  assert.match(after, /Tomatoes are planted in May\./, 'old version stays in the history');
  assert.match(after, /Tomatoes are planted in April\./);
  assert.match(after, /aria-label="Version history, newest first"/);
});

test('a stale version is 409, keeps the typed text, and writes nothing', async () => {
  await create();
  await t.post('/library/save', { collection: 'shared', fact_id: 'garden.tomatoes', expected_version: '1', content: 'Newer text.', source: 's' });
  const before = await t.snapshot();
  const res = await t.post('/library/save', { collection: 'shared', fact_id: 'garden.tomatoes', expected_version: '1', content: 'My <b>stale</b> edit', source: 's' });
  assert.equal(res.status, 409);
  const html = await res.text();
  assert.match(html, /fact changed/);
  assert.match(html, /My &#60;b&#62;stale&#60;\/b&#62; edit/);
  assert.doesNotMatch(html, /<b>stale/);
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.call('get_fact', { collection: 'shared', id: 'garden.tomatoes' })).content, 'Newer text.');
});

test('invalid input returns 400 naming the field, with values preserved', async () => {
  const before = await t.snapshot();
  for (const [fields, pattern] of [[{ fact_id: 'bad id' }, /IDs use 1 to 128/], [{ content: '   ' }, /1 to 8000/], [{ valid_from: 'tomorrow' }, /Dates use/], [{ valid_from: '2026-05-01', expires_at: '2026-04-01' }, /after its start/], [{ expected_version: 'x' }, /Check the form/]]) {
    const res = await create(fields);
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(await res.text(), pattern);
  }
  assert.equal((await create({ collection: 'nope' })).status, 403);
  assert.equal((await t.post('/library/save', { collection: 'shared', fact_id: 'x', expected_version: '0', content: 'a' }, { items: [] })).status, 303);
  assert.notEqual(await t.snapshot(), before);
  const dup = await t.app(new Request('http://127.0.0.1:43210/library/save', { method: 'POST', headers: { cookie: t.cookie, origin: 'http://127.0.0.1:43210', 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${t.csrf}&collection=shared&collection=aurora&fact_id=y&expected_version=0&content=z` }));
  assert.equal(dup.status, 400, 'a repeated field is refused');
});

test('search: lexical hits, exact ID, no matches, bad query, hostile query is escaped', async () => {
  await create();
  await create({ fact_id: 'garden.compost', content: 'Compost is turned every Sunday.' });
  const hit = await (await t.get('/library?q=tomatoes')).text();
  assert.match(hit, /garden\.tomatoes/);
  assert.doesNotMatch(hit, /garden\.compost/);
  assert.match(await (await t.get('/library?q=garden.compost')).text(), /garden\.compost/);
  assert.match(await (await t.get('/library?q=zzzznothing')).text(), /No matching facts/);
  const bad = await t.get('/library?q=a');
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /2 to 500 characters/);
  const hostile = await t.get('/library?q=' + encodeURIComponent(XSS));
  assertNoRawXss(assert, await hostile.text());
  assert.equal((await t.get('/library?mode=semantic')).status, 400);
  assert.equal((await t.get('/library?limit=999')).status, 400);
  assert.equal((await t.get('/library?collection=aurora')).status, 200);
  assert.doesNotMatch(await (await t.get('/library?collection=nope')).text(), /garden\.tomatoes.*nope/s);
  assert.equal((await t.get('/library?collection=shared&collection=aurora')).status, 400);
});

test('relations show a possible conflict between related facts', async () => {
  await create({ fact_id: 'pw.a', content: 'Router password rotation happens every 90 days.' });
  await create({ fact_id: 'pw.b', content: 'Router password rotation happens every 30 days.' });
  const html = await (await t.get('/library/fact/shared/pw.a')).text();
  assert.match(html, /Related facts/);
  assert.match(html, /Possible conflict[^<]*: <a href="\/library\/fact\/shared\/pw\.b">pw\.b<\/a>/);
});

test('delete needs confirmation and the right version; the tombstone shows no text anywhere', async () => {
  await create({ fact_id: 'secret.one', content: 'Fictional secret plum-17.' });
  const base = { collection: 'shared', fact_id: 'secret.one', expected_version: '1' };
  assert.equal((await t.post('/library/delete', base)).status, 400, 'no confirm');
  assert.equal((await t.post('/library/delete', { ...base, confirm: 'yes' })).status, 400);
  assert.equal((await t.post('/library/delete', { ...base, expected_version: '9', confirm: 'delete' })).status, 409);
  const done = await t.post('/library/delete', { ...base, confirm: 'delete' });
  assert.equal(done.status, 303);
  assert.equal(location(done).searchParams.get('notice'), 'deleted');
  const tomb = await t.get('/library/fact/shared/secret.one');
  assert.equal(tomb.status, 200);
  const html = await tomb.text();
  assert.match(html, /Tombstone/);
  assert.match(html, /No text is shown/);
  assert.doesNotMatch(html, /plum-17/);
  assert.doesNotMatch(await (await t.get('/library')).text(), /plum-17|secret\.one/);
  assert.equal((await t.post('/library/save', { ...base, expected_version: '2', content: 'again' })).status, 409, 'a deleted ID is reserved');
});

test('purge is two steps: preview writes nothing, confirm needs permanent; text is gone afterwards', async () => {
  await create({ fact_id: 'secret.two', content: 'Fictional secret mango-99.' });
  const base = { collection: 'shared', fact_id: 'secret.two', expected_version: '1' };
  const before = await t.snapshot();
  const preview = await t.post('/library/purge/preview', base);
  assert.equal(preview.status, 200);
  const page = await preview.text();
  assert.match(page, /This cannot be undone/);
  assert.doesNotMatch(page, /mango-99/);
  assert.equal(hidden(page, 'confirm'), 'permanent');
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.post('/library/purge/preview', { ...base, expected_version: '5' })).status, 409);
  assert.equal((await t.post('/library/purge/confirm', base)).status, 400);
  assert.equal((await t.post('/library/purge/confirm', { ...base, confirm: 'delete' })).status, 400);
  assert.equal((await t.post('/library/purge/confirm', { ...base, expected_version: '4', confirm: 'permanent' })).status, 409);
  assert.equal(await t.snapshot(), before);
  const done = await t.post('/library/purge/confirm', { ...base, confirm: 'permanent' });
  assert.equal(done.status, 303);
  assert.equal(location(done).pathname, '/library');
  assert.equal((await t.get('/library/fact/shared/secret.two')).status, 404);
  assert.doesNotMatch(await (await t.get('/library')).text(), /mango-99/);
  assert.equal((await t.db.prepare('SELECT COUNT(*) n FROM memory_versions').first()).n, 0);
});

test('hostile facts are escaped on the list, detail, edit form and history', async () => {
  await create({ fact_id: 'xss.fact', content: XSS, source: XSS });
  await t.post('/library/save', { collection: 'shared', fact_id: 'xss.fact', expected_version: '1', content: XSS + ' v2', source: XSS });
  for (const path of ['/library', '/library/fact/shared/xss.fact', '/library?q=alert']) assertNoRawXss(assert, await (await t.get(path)).text());
  const detail = await (await t.get('/library/fact/shared/xss.fact')).text();
  assert.match(detail, /<textarea[^>]*>&#60;script&#62;alert\(1\)/);
  const retry = await t.post('/library/save', { collection: 'shared', fact_id: 'xss.fact', expected_version: '1', content: XSS, source: XSS });
  assertNoRawXss(assert, await retry.text());
});

test('methods and unknown routes: wrong method 405, missing fact 404, hostile IDs rejected', async () => {
  assert.equal((await t.get('/library/save')).status, 405);
  assert.equal((await t.post('/library', {})).status, 405);
  assert.equal((await t.get('/library/fact/shared/missing.id')).status, 404);
  assert.equal((await t.get('/library/fact/nope/x')).status, 403);
  assert.equal((await t.get('/library/fact/shared/' + encodeURIComponent('<b>'))).status, 400);
  assert.equal((await t.get('/library/fact/shared/%2e%2e%2fsecret')).status, 404);
  assert.equal((await t.post('/library/save', {}, { csrf: 'bad' })).status, 403);
  assert.equal((await t.get('/library/restore')).status, 404);
});

test('Library shows the owner audit notice only when attestation is advisory or strict', async () => {
  for (const [attestationMode, shown] of [[undefined, false], ['off', false], ['advisory', true], ['strict', true]]) {
    const t = await studio({ pages: [library], attestationMode });
    try {
      for (const [cookie, notice] of [[t.cookie, /Owner audit view/], [`${t.cookie}; sm_studio_language=it`, /Vista di audit del proprietario/]]) {
        const html = await (await t.get('/library', { headers: { cookie } })).text();
        assert.equal(notice.test(html), shown, String(attestationMode));
      }
    } finally { await t.cleanup(); }
  }
});

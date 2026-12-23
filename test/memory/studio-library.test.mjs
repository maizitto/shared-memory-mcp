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
  assert.ok(after.indexOf('<pre class="proposed-text">Tomatoes are planted in April.</pre>') < after.indexOf('<dl class="meta">'), 'current text appears before metadata');
  assert.ok(after.indexOf('<h2>History</h2>') < after.indexOf('<summary>Time travel</summary>'), 'history appears before time travel');
  assert.ok(after.indexOf('<summary>Time travel</summary>') < after.indexOf('<h2 id="edit-h">Edit</h2>'), 'time travel appears before edit');
  assert.ok(after.indexOf('<h2 id="edit-h">Edit</h2>') < after.indexOf('<h2 id="danger-h">Delete or erase</h2>'), 'edit appears before delete');
  assert.ok(after.indexOf('Version 2') < after.indexOf('Version 1'), 'history is newest first');
  assert.match(after, /<span class="status-pill">saved<\/span>/);
  assert.doesNotMatch(after, /<span class="status-pill">put<\/span>/);
  assert.match(after, /Tomatoes are planted in May\./, 'old version stays in the history');
  assert.match(after, /Tomatoes are planted in April\./);
  assert.match(after, /aria-label="Version history, newest first"/);
  const afterIt = await (await t.get('/library/fact/shared/garden.tomatoes', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(afterIt, /<span class="status-pill">salvato<\/span>/);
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
  const badHtml = await bad.text();
  assert.match(badHtml, /2 to 500 characters/);
  assert.doesNotMatch(badHtml, /No matching facts|No facts yet/);
  assert.doesNotMatch(badHtml, /<details class="panel" open>/);
  const badLimit = await t.get('/library?limit=999');
  assert.equal(badLimit.status, 400);
  const badLimitHtml = await badLimit.text();
  assert.match(badLimitHtml, /The limit is not valid\. \(limit\)/);
  assert.match(badLimitHtml, /<a[^>]*href="\/library">Back to Library<\/a>/);
  assert.doesNotMatch(badLimitHtml, /No matching facts|No facts yet/);
  assert.doesNotMatch(badLimitHtml, /<details class="panel" open>/);
  const badLimitIt = await t.get('/library?limit=999', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
  const badLimitItHtml = await badLimitIt.text();
  assert.match(badLimitItHtml, /Il limite non è valido\. \(limit\)/);
  assert.match(badLimitItHtml, /<a[^>]*href="\/library">Torna alla Libreria<\/a>/);
  assert.doesNotMatch(badLimitItHtml, /Nessun fatto corrispondente|Ancora nessun fatto/);
  assert.doesNotMatch(badLimitItHtml, /<details class="panel" open>/);
  assert.match(badHtml, /<a[^>]*href="\/library">Back to Library<\/a>/);
  const hostile = await t.get('/library?q=' + encodeURIComponent(XSS));
  assertNoRawXss(assert, await hostile.text());
  assert.equal((await t.get('/library?mode=semantic')).status, 400);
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
  assert.match(html, /<span class="status-pill pill-deleted">deleted<\/span>/);
  assert.doesNotMatch(html, /plum-17/);
  const tombIt = await (await t.get('/library/fact/shared/secret.one', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(tombIt, /<span class="status-pill pill-deleted">eliminato<\/span>/);
  assert.doesNotMatch(await (await t.get('/library')).text(), /plum-17|secret\.one/);
  assert.equal((await t.post('/library/save', { ...base, expected_version: '2', content: 'again' })).status, 409, 'a deleted ID is reserved');
});

test('detail metadata and history use exact timestamps while edit inputs keep raw values', async () => {
  await create({ fact_id: 'ts.detail', observed_at: '2026-06-01T01:02:03Z', valid_from: '2026-06-02T04:05:06.250Z', expires_at: '2099-01-01T00:00:00.000Z' });
  const html = await (await t.get('/library/fact/shared/ts.detail')).text();
  assert.match(html, /Observed<\/dt><dd><time datetime="2026-06-01T01:02:03\.000Z">2026-06-01T01:02:03\.000Z<\/time><\/dd>/);
  assert.match(html, /Valid from<\/dt><dd><time datetime="2026-06-02T04:05:06\.250Z">2026-06-02T04:05:06\.250Z<\/time><\/dd>/);
  assert.match(html, /Valid until<\/dt><dd><time datetime="2099-01-01T00:00:00\.000Z">2099-01-01 00:00 UTC<\/time><\/dd>/);
  assert.match(html, /valid <time datetime="2026-06-02T04:05:06\.250Z">2026-06-02T04:05:06\.250Z<\/time> → <time datetime="2099-01-01T00:00:00\.000Z">2099-01-01 00:00 UTC<\/time>/);
  assert.match(html, /id="edit-observed" name="observed_at" value="2026-06-01T01:02:03\.000Z"/);
  assert.match(html, /id="edit-from" name="valid_from" value="2026-06-02T04:05:06\.250Z"/);
  assert.match(html, /id="edit-until" name="expires_at" value="2099-01-01T00:00:00\.000Z"/);
});

test('purge is two steps: preview writes nothing, confirm needs permanent; text is gone afterwards', async () => {
  await create({ fact_id: 'secret.two', content: 'Fictional secret mango-99.' });
  const base = { collection: 'shared', fact_id: 'secret.two', expected_version: '1' };
  const before = await t.snapshot();
  const preview = await t.post('/library/purge/preview', base);
  assert.equal(preview.status, 200);
  const page = await preview.text();
  assert.match(page, /This cannot be undone/);
  assert.match(page, /State<\/dt><dd>current<\/dd>/);
  assert.doesNotMatch(page, /mango-99/);
  const previewIt = await t.post('/library/purge/preview', base, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
  assert.match(await previewIt.text(), /Stato<\/dt><dd>corrente<\/dd>/);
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
      for (const [cookie, notice] of [[t.cookie, /Owner view\./], [`${t.cookie}; sm_studio_language=it`, /Vista del proprietario\./]]) {
        const html = await (await t.get('/library', { headers: { cookie } })).text();
        assert.equal(notice.test(html), shown, String(attestationMode));
      }
    } finally { await t.cleanup(); }
  }
});

test('fact page shows pending proposal notice linking to the Inbox card anchor', async () => {
  await create({ fact_id: 'traced.fact', content: 'Version 1 text.' });
  const p1 = await t.propose('traced.fact', 'Version 2 candidate.', { expected_version: 1 });
  await t.call('propose_fact', { collection: 'aurora', fact_id: 'traced.fact', operation: 'put', expected_version: 0, content: 'Other collection.' });
  await t.propose('unrelated.fact', 'Unrelated.');
  const en1 = await (await t.get('/library/fact/shared/traced.fact')).text();
  assert.match(en1, /1 pending proposal for this fact\./);
  assert.match(en1, new RegExp(`<a href="/inbox\\?collection=shared#p-${p1.proposal_id}-h">Review in Inbox</a>`));
  const it1 = await (await t.get('/library/fact/shared/traced.fact', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(it1, /1 proposta in attesa per questo fatto\./);
  assert.match(it1, new RegExp(`<a href="/inbox\\?collection=shared#p-${p1.proposal_id}-h">Esamina nell’Inbox</a>`));

  await t.propose('traced.fact', 'Another candidate.', { expected_version: 1 });
  const en2 = await (await t.get('/library/fact/shared/traced.fact')).text();
  assert.match(en2, /2 pending proposals for this fact\./);
  const it2 = await (await t.get('/library/fact/shared/traced.fact', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(it2, /2 proposte in attesa per questo fatto\./);
});

test('Italian library has_more message uses collezione instead of collection', async () => {
  for (let i = 1; i <= 51; i++) {
    await create({ fact_id: `more.f${String(i).padStart(2, '0')}`, content: `Fictional fact number ${i}.` });
  }
  const html = await (await t.get('/library?collection=shared', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(html, /Restringi per collezione o con la ricerca\./);
  assert.doesNotMatch(html, /Restringi per collection/);
});

test('fact history marks added words with <ins> against previous version, caps at 20 newest, and never shows deleted text', async () => {
  await create({ fact_id: 'hist.diff', content: 'The quick brown fox jumps over the lazy dog.' });
  await t.post('/library/save', { collection: 'shared', fact_id: 'hist.diff', expected_version: '1', content: 'The quick brown fox leaps over the lazy dog.', source: 'owner note' });
  await t.post('/library/save', { collection: 'shared', fact_id: 'hist.diff', expected_version: '2', content: 'alpha beta gamma delta epsilon zeta', source: 'owner note' });
  const html = await (await t.get('/library/fact/shared/hist.diff')).text();
  const historyPart = html.slice(html.indexOf('<ol class="history"'), html.indexOf('</ol>'));
  // Version 2 added "leaps" relative to version 1.
  assert.match(historyPart, /Version 2[\s\S]*?<pre>The quick brown fox <ins>leaps<\/ins> over the lazy dog\.<\/pre>/);
  // Version 1 has no previous version -> plain text.
  assert.match(historyPart, /Version 1[\s\S]*?<pre>The quick brown fox jumps over the lazy dog\.<\/pre>/);
  // Version 3 has low overlap with v2 -> wordDiff returns null -> plain text.
  assert.match(historyPart, /Version 3[\s\S]*?<pre>alpha beta gamma delta epsilon zeta<\/pre>/);
  // No <del> tags inside history.
  assert.doesNotMatch(historyPart, /<del>/);

  // Over 20 versions: 21st oldest (v2) is NOT diffed against v1; newest 20 (v3..v22) ARE.
  let prev = 'Base sentence one two three four five six v0';
  await create({ fact_id: 'hist.cap', content: prev });
  for (let v = 2; v <= 22; v++) {
    const next = `Base sentence one two three four five six v${v}`;
    await t.post('/library/save', { collection: 'shared', fact_id: 'hist.cap', expected_version: String(v - 1), content: next, source: 'owner note' });
  }
  const capHtml = await (await t.get('/library/fact/shared/hist.cap')).text();
  const capHist = capHtml.slice(capHtml.indexOf('<ol class="history"'), capHtml.indexOf('</ol>'));
  assert.match(capHist, /<h3>Version 22<\/h3>[\s\S]*?<ins>v22<\/ins>/);
  assert.match(capHist, /<h3>Version 3<\/h3>[\s\S]*?<ins>v3<\/ins>/);
  assert.match(capHist, /<h3>Version 2<\/h3>[\s\S]*?<pre>Base sentence one two three four five six v2<\/pre>/);
  assert.doesNotMatch(capHist, /<h3>Version 2<\/h3>[\s\S]*?<ins>/);

  // Deleted fact never exposes text or diff.
  await t.post('/library/delete', { collection: 'shared', fact_id: 'hist.diff', expected_version: '3', confirm: 'delete' });
  const delHtml = await (await t.get('/library/fact/shared/hist.diff')).text();
  assert.doesNotMatch(delHtml, /quick brown fox|leaps|alpha beta|<ins>|<del>/);
});

test('fact page language switcher form sets return_to to the exact fact path', async () => {
  await create({ fact_id: 'lang.fact:1' });
  const html = await (await t.get('/library/fact/shared/lang.fact%3A1')).text();
  assert.match(html, /action="\/language" class="language-picker"><input type="hidden" name="csrf" value="[^"]+"><input type="hidden" name="return_to" value="\/library\/fact\/shared\/lang\.fact%3A1">/);
});

/** Overview page: counts, empty state, escaping, links, no writes. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
beforeEach(async () => { t = await studio({ pages: [overview] }); });
afterEach(async () => { await t.cleanup(); });

test('empty file shows a clear empty state and zero counts', async () => {
  const res = await t.get('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Nothing here yet/);
  assert.match(html, /<main id="main"/);
  assert.match(html, /aria-current="page">Overview/);
  assert.match(html, /Local only\./);
  assert.match(html, /<dt>Facts<\/dt><dd>0/);
  for (const href of ['/library', '/inbox', '/health', '/activity', '/context', '/settings', '/settings/import']) assert.ok(html.includes(`href="${href}"`), href);
});

test('counts come from the database: facts, waiting, blocked and health', async () => {
  const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'a.one', content: 'Router password rotation happens every 90 days.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'a.two', content: 'Router password rotation happens every 30 days.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'aurora', fact_id: 'b.one', content: 'Aurora fact', expected_version: 0 });
  await t.propose('p.new', 'Waiting proposal');
  const stale = await t.propose('p.stale', 'Stale base', { expected_version: 0 });
  await t.propose('a.one', 'Competing change', { expected_version: 4 });
  void stale;
  const html = await (await t.get('/')).text();
  assert.match(html, /<dt>Facts<\/dt><dd>3<small class="muted"> \/ 400<\/small>/);
  assert.match(html, /<dt>Waiting proposals<\/dt><dd>3<\/dd>/);
  assert.match(html, /<dt>Cannot apply<\/dt><dd>1<\/dd>/);
  assert.match(html, /1 possible conflict/);
  assert.doesNotMatch(html, /Nothing here yet/);
  assert.match(html, /<th scope="row"><a href="\/library\?collection=shared">shared<\/a><\/th><td>2 of 200<\/td>/);
  assert.match(html, /<th scope="row"><a href="\/library\?collection=aurora">aurora<\/a><\/th><td>1 of 200<\/td>/);
  assert.match(html, /Database<\/dt><dd class="mono"|Database<\/dt><dd><span class="mono">/);
});

test('hostile text in facts and collections is escaped everywhere', async () => {
  const owner = ownerPrincipal({ collections: ['shared'] });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'xss.fact', content: XSS, source: XSS, expected_version: 0 });
  await t.propose('xss.proposal', XSS, { source: XSS });
  const html = await (await t.get('/')).text();
  assertNoRawXss(assert, html);
});

test('notice codes render from the allowlist only and GET never writes', async () => {
  const before = await t.snapshot();
  assert.match(await (await t.get('/?notice=saved')).text(), /Fact saved\./);
  const hostile = await (await t.get('/?notice=%3Cscript%3E&written=%3Cb%3E')).text();
  assert.doesNotMatch(hostile, /<script>|<b>/);
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.post('/', {})).status, 405);
});

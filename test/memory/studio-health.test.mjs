/** Health page: read-only doctor report. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as health from '../../local/studio/pages/health.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { runDoctor } from '../../local/living.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
beforeEach(async () => { t = await studio({ pages: [health] }); });
afterEach(async () => { await t.cleanup(); });
const save = (id, content, extra = {}, collection = 'shared') => saveFactDirect(t.db, owner, { collection, fact_id: id, content, expected_version: 0, ...extra });

test('empty collections report no findings and the page is read-only', async () => {
  const html = await (await t.get('/health')).text();
  assert.match(html, /No findings/);
  assert.match(html, /<strong>Read-only\.<\/strong>/);
  assert.doesNotMatch(html, /<form method="post" action="\/(?!close|language)/);
  assert.match(html, /aria-current="page">Health/);
  assert.match(html, /name="stale_days"[^>]*value="180"/);
  assert.match(html, /name="expiring_days"[^>]*value="14"/);
});

test('findings match diagnoseCollection and link to the facts', async () => {
  await save('pw.a', 'Router password rotation happens every 90 days.');
  await save('pw.b', 'Router password rotation happens every 30 days.');
  await save('dup.a', 'The weekly review happens on Friday afternoon at the office.');
  await save('dup.b', 'The weekly review happens on Friday afternoon at the office.');
  await save('old.fact', 'Parking permit is valid.', { valid_from: '2020-01-01', expires_at: '2021-01-01' });
  await save('soon.fact', 'Gym pass', { valid_from: '2020-01-01', expires_at: new Date(Date.now() + 3 * 86400000).toISOString() });
  await save('future.fact', 'Starts later', { valid_from: '2099-01-01' });
  const [report] = await runDoctor(t.db, owner, ['shared']);
  const html = await (await t.get('/health?collection=shared')).text();
  assert.match(html, new RegExp(`${report.facts_checked} fact\\(s\\) checked`));
  assert.match(html, /<section class="report-section" aria-labelledby="dup-shared">/);
  assert.match(html, new RegExp(`Duplicates \\(${report.summary.duplicates}\\)`));
  assert.match(html, new RegExp(`Possible conflicts \\(${report.summary.possible_conflicts}\\)`));
  assert.match(html, /Expired \(1\)/);
  assert.match(html, /Expiring soon \(1\)/);
  assert.match(html, /Not yet valid \(1\)/);
  assert.match(html, /<a href="\/library\/fact\/shared\/pw\.a">pw\.a<\/a>/);
  assert.match(html, /different values/);
  assert.doesNotMatch(html, /No findings/);
});

test('settings filter the report and bad values are 400; GET never writes', async () => {
  await save('old.one', 'An old fact', { observed_at: '2020-01-01', valid_from: '2020-01-01' });
  await t.db.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE fact_id=?').bind(Date.UTC(2020, 0, 1), 'old.one').run(); // fixture: age the version
  const before = await t.snapshot();
  assert.match(await (await t.get('/health?stale_days=3650')).text(), /Possibly stale \(0\)|None\./);
  assert.match(await (await t.get('/health?stale_days=30')).text(), /Possibly stale \(1\)/);
  for (const q of ['stale_days=0', 'stale_days=3651', 'stale_days=abc', 'expiring_days=-1', 'expiring_days=99999', 'stale_days=1&stale_days=2']) {
    const res = await t.get('/health?' + q);
    assert.equal(res.status, 400, q);
    assert.match(await res.text(), /Check the form values/);
  }
  assert.equal(await t.snapshot(), before);
});

test('multiple collections: all by default, one when selected', async () => {
  await save('a.fact', 'Shared fact');
  await save('b.fact', 'Aurora fact', {}, 'aurora');
  const all = await (await t.get('/health')).text();
  assert.match(all, /<h2 id="h-shared">shared<\/h2>/);
  assert.match(all, /<h2 id="h-aurora">aurora<\/h2>/);
  const one = await (await t.get('/health?collection=aurora')).text();
  assert.doesNotMatch(one, /id="h-shared"/);
  assert.match(one, /id="h-aurora"/);
});

test('hostile text is escaped and POST is not allowed', async () => {
  await save('xss.a', XSS + ' alpha beta gamma delta', { source: XSS });
  await save('xss.b', XSS + ' alpha beta gamma delta', { source: XSS });
  assertNoRawXss(assert, await (await t.get('/health')).text());
  assert.equal((await t.post('/health', {})).status, 405);
});

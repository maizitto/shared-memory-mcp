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
  assert.match(html, /<details class="about-view"><summary>About these checks<\/summary>[\s\S]*Lexical hints only/);
  assert.match(html, /<details class="report-section"><summary>Checks with no findings \(6\)<\/summary><dl class="meta">/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b[^>]*><summary>Checks with no findings/);
  const beforeReports = html.split('<article class="panel"')[0];
  assert.equal([...beforeReports.matchAll(/<div class="notice\b[^>]*>(?!<p><strong>Owner view\.<\/strong>)/g)].length, 1, 'at most one grey notice of Health precedes the reports');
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
  assert.match(html, new RegExp(`${report.facts_checked} ${report.facts_checked === 1 ? 'fact' : 'facts'} checked`));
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
  assert.match(await (await t.get('/health?stale_days=3650')).text(), /<dt>Possibly stale<\/dt><dd><span class="mono">0<\/span><\/dd>/);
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

test('attestation summary appears after reports and zero-item checks merge into one compact metaList', async () => {
  await save('dup.a', 'The weekly review happens on Friday afternoon at the office.');
  await save('dup.b', 'The weekly review happens on Friday afternoon at the office.');
  const html = await (await t.get('/health?collection=shared')).text();
  const reportPos = html.indexOf('aria-labelledby="h-shared"');
  const attPos = html.indexOf('Attestation verification');
  assert.ok(reportPos > 0 && attPos > reportPos, 'attestation summary follows the reports');
  assert.doesNotMatch(html, /<p class="muted small">None\.<\/p>/);
  const dupPos = html.indexOf('id="dup-shared"');
  const zeroPos = html.indexOf('id="zero-shared"');
  assert.ok(dupPos > 0 && zeroPos > dupPos, 'zero-item checks appear after sections with items');
  assert.match(html, /<h3 id="zero-shared">Checked, nothing found<\/h3><dl class="meta">/);
  assert.match(html, /<dt>Possible conflicts<\/dt><dd><span class="mono">0<\/span><\/dd>/);
  assert.match(html, /<dt>Expired<\/dt><dd><span class="mono">0<\/span><\/dd>/);
  assert.match(html, /<dt>Possibly stale<\/dt><dd><span class="mono">0<\/span><\/dd>/);
});

test('partial relation analysis keeps warning and avoids "nothing found" heading for zero-item checks', async () => {
  const insertV = t.db.raw.prepare('INSERT INTO memory_versions(owner_id,collection_id,fact_id,version,operation,payload_json,actor,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?)');
  const insertF = t.db.raw.prepare('INSERT INTO memory_facts(owner_id,collection_id,id,version,deleted,indexed_version,indexed_fingerprint,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)');
  t.db.raw.exec('BEGIN');
  for (let i = 0; i < 1001; i++) {
    const id = `health.partial.${String(i).padStart(4, '0')}`;
    const payload = JSON.stringify({ collection: 'shared', request_id: `req-${i}`, fact_id: id, operation: 'put', expected_version: 0, content: 'identical weekly health partial text', source: 'fixture', observed_at: '2020-01-01T00:00:00.000Z', valid_from: '2020-01-01T00:00:00.000Z', expires_at: null });
    insertV.run('local-owner', 'shared', id, 1, 'put', payload, 'actor', 1);
    insertF.run('local-owner', 'shared', id, 1, 0, 0, null, 1);
  }
  t.db.raw.exec('COMMIT');
  const html = await (await t.get('/health?collection=shared')).text();
  assert.match(html, /<strong>Partial relation analysis\.<\/strong>/);
  assert.match(html, /Duplicate\/conflict lists are incomplete; empty or short lists do not prove absence\./);
  assert.match(html, /<h3 id="dup-shared">Duplicates \(1000\)<\/h3>/);
  assert.match(html, /<h3 id="zero-shared">Checks with 0 items listed<\/h3><dl class="meta">/);
  assert.doesNotMatch(html, /Checked, nothing found/);
  assert.match(html, /<dt>Possible conflicts<\/dt><dd><span class="mono">0<\/span><\/dd>/);
});

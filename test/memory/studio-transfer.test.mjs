/** Import (preview -> explicit confirm -> pending proposals) and export (attachment, byte-for-byte with the existing functions). */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as transfer from '../../local/studio/pages/transfer.mjs';
import { saveFactDirect, deleteFactDirect } from '../../local/studio/actions.mjs';
import { exportCollection } from '../../src/memory/retention.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
beforeEach(async () => { t = await studio({ pages: [transfer] }); });
afterEach(async () => { await t.cleanup(); });
const MD = '# Garden\n- Tomatoes are planted in May\n- Compost is turned every Sunday\n\n<script>alert(1)</script>\n';

test('the import/export page explains privacy, shows the form and lists exports; no restore exists', async () => {
  const html = await (await t.get('/settings/import')).text();
  assert.match(html, /<label for="imp-text">Markdown<\/label>/);
  assert.match(html, /data-fill-textarea="imp-text"/);
  assert.match(html, /can contain personal or sensitive text/);
  assert.match(html, /There is no restore in Studio/);
  assert.match(html, /href="\/settings\/export\?collection=shared&#38;format=json"|href="\/settings\/export\?collection=shared&amp;format=json"/);
  for (const path of ['/settings/restore', '/restore', '/settings/import/restore']) assert.equal((await t.get(path)).status, 404, path);
});

test('preview shows what would be proposed and writes nothing; markup stays text', async () => {
  const before = await t.snapshot();
  const res = await t.post('/settings/import/preview', { collection: 'shared', name: 'garden.md', text: MD });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Preview: 3 proposal\(s\)/);
  assert.match(html, /<ol class="preview-list">/);
  assert.match(html, /<ul class="content-list">/);
  assert.match(html, /Nothing is saved yet\./);
  assert.match(html, /Garden: Tomatoes are planted in May/);
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assertNoRawXss(assert, html);
  assert.match(html, /name="confirm" value="propose"/);
  assert.equal(await t.snapshot(), before);
});

test('confirmation creates pending proposals only and goes to the Inbox with counts', async () => {
  assert.equal((await t.post('/settings/import', { collection: 'shared', name: 'garden.md', text: MD })).status, 400, 'confirm is required');
  const res = await t.post('/settings/import', { collection: 'shared', name: 'garden.md', text: MD, confirm: 'propose' });
  assert.equal(res.status, 303);
  const url = location(res);
  assert.equal(url.pathname, '/inbox');
  assert.deepEqual([url.searchParams.get('notice'), url.searchParams.get('proposed')], ['imported', '3']);
  assert.equal((await t.db.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status='pending'").first()).n, 3);
  assert.equal((await t.db.prepare('SELECT COUNT(*) n FROM memory_facts').first()).n, 0, 'no fact is approved by an import');
  const again = await t.post('/settings/import', { collection: 'shared', name: 'garden.md', text: MD, confirm: 'propose' });
  assert.equal(again.status, 303);
  assert.equal((await t.db.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status='pending'").first()).n, 3, 'importing the same file twice does not duplicate proposals');
});

test('import validates collection, size and emptiness; the body limit is 413', async () => {
  assert.equal((await t.post('/settings/import/preview', { collection: 'shared', text: '' })).status, 400);
  assert.equal((await t.post('/settings/import/preview', { collection: 'nope', text: MD })).status, 403);
  const overLong = await t.post('/settings/import/preview', { collection: 'shared', text: '- ' + 'x'.repeat(9000) });
  assert.equal(overLong.status, 200, 'an over-long item is skipped, not an error');
  const overLongHtml = await overLong.text();
  assert.match(overLongHtml, /Skipped \(1\)/);
  assert.match(overLongHtml, /<ul class="content-list">/);
  const big = await t.post('/settings/import/preview', { collection: 'shared', text: 'y'.repeat(1024 * 1024 + 10) });
  assert.equal(big.status, 413);
  const wrongType = await t.app(new Request('http://127.0.0.1:43210/settings/import', { method: 'POST', headers: { cookie: t.cookie, origin: 'http://127.0.0.1:43210', 'content-type': 'multipart/form-data; boundary=x' }, body: 'x' }));
  assert.equal(wrongType.status, 415);
  const html = await (await t.post('/settings/import/preview', { collection: 'shared', name: '<b>evil</b>\n.md', text: MD })).text();
  assert.doesNotMatch(html, /<b>evil/);
});

test('export JSON and Markdown download as attachments and match the existing functions', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'exp.one', content: 'First exported fact.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'exp.one', content: 'First exported fact, revised.', expected_version: 1 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'exp.two', content: 'Second fact to be deleted.', expected_version: 0 });
  await deleteFactDirect(t.db, owner, { collection: 'shared', fact_id: 'exp.two', expected_version: 1 });
  const before = await t.snapshot();
  const json = await t.get('/settings/export?collection=shared&format=json');
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-disposition'), /^attachment; filename="shared-memory-shared-\d{8}\.json"$/);
  assert.match(json.headers.get('content-type'), /^application\/json/);
  assert.equal(json.headers.get('x-content-type-options'), 'nosniff');
  const data = JSON.parse(await json.text());
  const direct = await exportCollection(t.db, owner, { collection: 'shared' }, Date.parse(data.exported_at_utc));
  assert.equal(JSON.stringify(data), JSON.stringify(direct), 'identical to the existing export for the same instant');
  assert.equal(data.facts.length, 2);
  const md = await t.get('/settings/export?collection=shared&format=markdown');
  assert.match(md.headers.get('content-disposition'), /filename="shared-memory-shared-\d{8}\.md"/);
  const mdText = await md.text();
  assert.match(mdText, /^# Shared memory: shared/);
  assert.match(mdText, /First exported fact, revised\./);
  assert.doesNotMatch(mdText, /Second fact to be deleted/);
  assert.equal(await t.snapshot(), before, 'exporting writes nothing');
});

test('export refuses unknown collections, formats and missing parameters', async () => {
  assert.equal((await t.get('/settings/export')).status, 400);
  assert.equal((await t.get('/settings/export?collection=nope&format=json')).status, 403);
  assert.equal((await t.get('/settings/export?collection=shared&format=xml')).status, 400);
  assert.equal((await t.get('/settings/export?collection=shared&collection=aurora')).status, 400);
  assert.equal((await t.post('/settings/export', {})).status, 405);
});

test('hostile collection and fact text never reach the markup or the filename', async () => {
  const hostile = await studio({ pages: [transfer], collections: ['shared'] });
  try {
    await saveFactDirect(hostile.db, ownerPrincipal({ collections: ['shared'] }), { collection: 'shared', fact_id: 'xss.fact', content: XSS, source: XSS, expected_version: 0 });
    const res = await hostile.get('/settings/export?collection=shared&format=markdown');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="[A-Za-z0-9._-]+"$/);
    const page = await (await hostile.get('/settings/import')).text();
    assertNoRawXss(assert, page);
  } finally { await hostile.cleanup(); }
});

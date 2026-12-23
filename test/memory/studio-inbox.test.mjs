/** Inbox: digest-bound approval, edit, reject, approve what is shown, advisory suggestions, escaping. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import { saveFactDirect, inboxApprove, inboxEdit, inboxApproveAll } from '../../local/studio/actions.mjs';
import { wordDiff, inboxModel } from '../../local/studio/read-model.mjs';
import { preText } from '../../local/studio/components.mjs';
import * as errors from '../../local/studio/errors.mjs';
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
  assert.match(html, /Starts from version 1, but the current version is 2\. Reject it and ask the assistant to propose it again\./);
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
  assert.match(en, new RegExp(`<div class="panel-head"><h3 id="${id}-h"><a href="/library/fact/shared/del\\.one">del\\.one</a></h3><span><span class="status-pill pill-pending">pending</span> <span class="status-pill pill-danger">deletion</span></span></div>`));
  assert.match(en, new RegExp(`<button class="button button-danger" aria-describedby="${id}-h">Approve deletion</button>`));
  assert.match(en, new RegExp(`<button class="button button-outline" aria-describedby="${id}-h">Reject</button>`));
  assert.doesNotMatch(en, /Approve and save/);
  const it = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(it, new RegExp(`<div class="panel-head"><h3 id="${id}-h"><a href="/library/fact/shared/del\\.one">del\\.one</a></h3><span><span class="status-pill pill-pending">in attesa</span> <span class="status-pill pill-danger">eliminazione</span></span></div>`));
  assert.match(it, new RegExp(`<button class="button button-danger" aria-describedby="${id}-h">Approva eliminazione</button>`));
});

test('bulk approval excludes deletions in the UI and server-side POST', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.a', content: 'First fact.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.b', content: 'Second fact.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.blocked', content: 'Moved fact.', expected_version: 0 });
  const keep1 = await t.propose('keep.one', 'Keep me.');
  const delA = await t.call('propose_fact', { collection: 'shared', fact_id: 'del.a', operation: 'delete', expected_version: 1 });
  await t.call('propose_fact', { collection: 'shared', fact_id: 'del.blocked', operation: 'delete', expected_version: 1 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.blocked', content: 'Moved v2.', expected_version: 1 });
  const en1 = await (await t.get('/inbox')).text();
  const it1 = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.doesNotMatch(en1, /action="\/inbox\/approve-all"/, '1 put + 1 deletion must not show bulk section');
  assert.doesNotMatch(it1, /action="\/inbox\/approve-all"/);
  assert.doesNotMatch(en1, /including \d+ deletion/);

  const keep2 = await t.propose('keep.two', 'Keep me too.');
  await t.call('propose_fact', { collection: 'shared', fact_id: 'del.b', operation: 'delete', expected_version: 1 });
  const en2 = await (await t.get('/inbox')).text();
  const it2 = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(en2, /Approve the 2 shown in shared/);
  assert.match(en2, /Deletions are not included: approve each one on its own\./);
  assert.match(it2, /Approva le 2 mostrate in shared/);
  assert.match(it2, /Le eliminazioni non sono incluse: approva ognuna singolarmente\./);
  assert.doesNotMatch(en2, /including \d+ deletion/);
  assert.doesNotMatch(it2, /inclus[ae] \d+ eliminazion/);
  const shownValues = [...en2.matchAll(/name="item" value="([^"]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(shownValues, [`${keep1.proposal_id}:${keep1.digest}`, `${keep2.proposal_id}:${keep2.digest}`].sort());

  // Hand-made POST containing a valid deletion proposal alongside a valid put.
  const hand = await t.post('/inbox/approve-all', { collection: 'shared' }, {
    items: [`${keep1.proposal_id}:${keep1.digest}`, `${delA.proposal_id}:${delA.digest}`]
  });
  assert.equal(hand.status, 303);
  const url = location(hand);
  assert.deepEqual([url.searchParams.get('notice'), url.searchParams.get('written'), url.searchParams.get('skipped')], ['bulk', '1', '1']);
  assert.equal((await fact('keep.one')).content, 'Keep me.');
  assert.equal((await fact('del.a')).content, 'First fact.', 'deletion was not approved');
  const stillPending = await t.db.prepare("SELECT status FROM memory_proposals WHERE id=?").bind(delA.proposal_id).first();
  assert.equal(stillPending?.status, 'pending');

  // Direct action test with only a deletion.
  const onlyDel = await inboxApproveAll(t.db, owner, { collection: 'shared', items: [`${delA.proposal_id}:${delA.digest}`] });
  assert.deepEqual(onlyDel, { ok: true, written: 0, approved_not_written: 0, skipped: 1 });
  assert.equal((await fact('del.a')).content, 'First fact.');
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

const stripDiffTags = html => html.replace(/<\/?(?:del|ins)>/g, '');

test('wordDiff preserves exact text with whitespace, newlines, HTML-like, bidi and control chars and respects bounds', () => {
  const prev = 'Alpha  beta\t<b>gamma</b>\nline\u202etwo\x07 end   keep one two three four five';
  const curr = 'Alpha  delta\t<script>gamma</script>\nline\u202etwo\x00 end   keep one two three four five';
  const diff = wordDiff(prev, curr);
  assert.ok(diff, 'expected a diff when most words are common');
  const prevHtml = `<pre class="diff-current">${diff.previous.map(s => (s.type === 'del' ? `<del>${preText(s.text).slice(5, -6)}</del>` : preText(s.text).slice(5, -6))).join('')}</pre>`;
  const currHtml = `<pre class="proposed-text">${diff.current.map(s => (s.type === 'add' ? `<ins>${preText(s.text).slice(5, -6)}</ins>` : preText(s.text).slice(5, -6))).join('')}</pre>`;
  assert.equal(stripDiffTags(prevHtml), preText(prev, 'diff-current'));
  assert.equal(stripDiffTags(currHtml), preText(curr, 'proposed-text'));
  assert.match(prevHtml, /<del>[^<]+<\/del>/);
  assert.match(currHtml, /<ins>[^<]+<\/ins>/);

  // Too few common words -> null.
  assert.equal(wordDiff('alpha beta gamma delta epsilon', 'one two three four five'), null);
  // Over 600 tokens per side -> null.
  const many = Array.from({ length: 301 }, (_, i) => `w${i}`).join(' ');
  assert.equal(wordDiff(many, many), null);
  // Identical text -> same only.
  const same = wordDiff('same words here', 'same words here');
  assert.deepEqual(same, { previous: [{ type: 'same', text: 'same words here' }], current: [{ type: 'same', text: 'same words here' }] });
  // Empty strings.
  assert.deepEqual(wordDiff('', ''), { previous: [], current: [] });
});

test('Inbox update card renders word diff, falls back when null, and links title to the fact page', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'upd.diff', content: 'Keep one two three four alpha beta\n<b>old</b>\u202e\x07 end', expected_version: 0 });
  const p = await t.propose('upd.diff', 'Keep one two three four gamma delta\n<b>new</b>\u202e\x07 end', { expected_version: 1 });
  const html = await (await t.get('/inbox')).text();
  assert.match(html, new RegExp(`<h3 id="p-${p.proposal_id}-h"><a href="/library/fact/shared/upd\\.diff">upd\\.diff</a></h3>`));
  const curMatch = /<pre class="diff-current">([\s\S]*?)<\/pre>/.exec(html);
  const propMatch = /<pre class="proposed-text">([\s\S]*?)<\/pre>/.exec(html);
  assert.ok(curMatch && propMatch);
  assert.match(curMatch[1], /<del>alpha beta/);
  assert.match(propMatch[1], /<ins>gamma delta/);
  assert.equal(stripDiffTags(`<pre class="diff-current">${curMatch[1]}</pre>`), preText('Keep one two three four alpha beta\n<b>old</b>\u202e\x07 end', 'diff-current'));
  assert.equal(stripDiffTags(`<pre class="proposed-text">${propMatch[1]}</pre>`), preText('Keep one two three four gamma delta\n<b>new</b>\u202e\x07 end', 'proposed-text'));

  // Low-overlap update falls back to plain <pre>.
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'upd.plain', content: 'one two three four five six', expected_version: 0 });
  await t.propose('upd.plain', 'alpha beta gamma delta epsilon zeta', { expected_version: 1 });
  const html2 = await (await t.get('/inbox')).text();
  assert.match(html2, /<pre class="diff-current">one two three four five six<\/pre>/);
  assert.match(html2, /<pre class="proposed-text">alpha beta gamma delta epsilon zeta<\/pre>/);
});

test('Inbox metadata rows follow the required order in English and Italian', async () => {
  await t.propose('meta.order', 'Meta order fact', { source: 'owner note', valid_from: '2026-01-01', expires_at: '2027-01-01' });
  const en = await (await t.get('/inbox')).text();
  const it = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  const dts = html => [.../<dl class="meta">([\s\S]*?)<\/dl>/.exec(html)[1].matchAll(/<dt>([^<]+)<\/dt>/g)].map(m => m[1]);
  assert.deepEqual(dts(en), ['Source', 'Proposed by', 'Version', 'Valid from', 'Valid until', 'Collection', 'Review by', 'Digest']);
  assert.deepEqual(dts(it), ['Fonte', 'Proposto da', 'Versione', 'Valido dal', 'Valido fino al', 'Collezione', 'Da rivedere entro', 'Digest']);
});

test('duplicate advice shows owner wording in EN/IT, clipped current text, and falls back for unknown relations', async () => {
  const longText = 'Shared garden compost rule stays valid every Sunday morning. ' + 'z'.repeat(700);
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'dup.orig', content: longText, expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'same.id', content: 'Exact unchanged content here.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'conf.a', content: 'Backup runs every 7 days on disk.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'other.col', content: 'Backup runs every 30 days on disk.', expected_version: 0 }, {});
  await saveFactDirect(t.db, owner, { collection: 'aurora', fact_id: 'dup.orig', content: 'Different collection text MUST NOT appear.', expected_version: 0 });
  await t.propose('dup.copy', longText);
  await t.propose('same.id', 'Exact unchanged content here.', { expected_version: 1 });
  await t.propose('conf.b', 'Backup runs every 14 days on disk.');

  const model = await inboxModel(t.db, owner, { collection: 'shared' });
  const copyItem = model.items.find(i => i.command.fact_id === 'dup.copy');
  assert.equal(copyItem.suggestions.matches[0].content, longText);

  const en = await (await t.get('/inbox?collection=shared')).text();
  const it = await (await t.get('/inbox?collection=shared', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.doesNotMatch(en, /get_fact|expected_version/);
  assert.doesNotMatch(it, /get_fact|expected_version/);
  assert.match(en, /This looks already covered by the fact below; reject it if it adds nothing\./);
  assert.match(en, /Same text as the current version\./);
  assert.match(en, /Same topic, but may differ\. Check which one is right; approving keeps both facts\./);
  assert.match(en, /Explicit conflicts become contested only if you approve a version that keeps the conflicting link\./);
  assert.match(it, /Sembra già coperto dal fatto qui sotto; rifiutalo se non aggiunge nulla\./);
  assert.match(it, /Stesso testo della versione corrente\./);
  assert.match(it, /Stesso argomento, ma può differire\. Verifica quale sia corretto; approvando restano entrambi i fatti\./);
  assert.match(it, /Nulla è stato unito o approvato: decidi tu\./);
  assert.match(en, /different values/);
  assert.match(en, /<pre>Shared garden compost rule stays valid every Sunday morning\. z+…<\/pre>/);
  assert.doesNotMatch(en, /Different collection text MUST NOT appear/);

  // Unknown relation falls back to englishText(m.suggestion).
  const routes = new Map();
  inbox.mount({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, {
    language: 'it', csrf: 'csrf-tok', presenceOnly: false, db: t.db, errors,
    principal: async () => ownerPrincipal({ collections: ['shared'] }),
    readModel: {
      inboxModel: async () => ({
        collections: ['shared'],
        items: [{
          id: 'p_unknown', collection: 'shared', digest: 'a'.repeat(64), creator: 'connection:test',
          created_at_ms: Date.now(), expires_at_ms: Date.now() + 60000, problem: null, current: null,
          command: { fact_id: 'unk.fact', operation: 'put', expected_version: 0, content: 'Hello', source: 's', valid_from: '2026-01-01T00:00:00Z' },
          suggestions: { advisory: true, note: 'MCP note should not appear', matches: [{ id: 'other.f', version: 2, relation: 'custom_rel', similarity: 0.8, reasons: [], suggestion: 'Fallback runtime advice.' }] }
        }]
      })
    },
    render: (opts, init = {}) => ({ ...opts, status: init.status ?? 200 })
  });
  const unkPage = await routes.get('GET /inbox')({ url: new URL('http://127.0.0.1:43210/inbox') });
  assert.match(unkPage.body, /<span lang="en">Fallback runtime advice\.<\/span>/);
  assert.doesNotMatch(unkPage.body, /MCP note should not appear/);
});

test('failed edit preserves submitted text appropriately for INVALID_TEXT, conflicts, and post-commit signing failure', async () => {
  const p = await t.propose('edit.keep', 'Original text');
  const base = { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest };

  // INVALID_TEXT: editable form with exact submitted collection, proposal_id and expected_digest.
  const tooLong = '<b>' + 'a'.repeat(8001);
  const invalid = await t.post('/inbox/edit', { ...base, content: tooLong });
  assert.equal(invalid.status, 400);
  const invHtml = await invalid.text();
  assert.match(invHtml, /action="\/inbox\/edit"/);
  assert.match(invHtml, new RegExp(`name="collection" value="shared"`));
  assert.match(invHtml, new RegExp(`name="proposal_id" value="${p.proposal_id}"`));
  assert.match(invHtml, new RegExp(`name="expected_digest" value="${p.digest}"`));
  assert.match(invHtml, /<textarea[^>]*name="content"[^>]*aria-invalid="true"[^>]*>&#60;b&#62;aaa/);
  assert.doesNotMatch(invHtml, /readonly/);
  assert.match(invHtml, /Save edited fact/);

  // Other failure (DIGEST_MISMATCH): readonly copy, no form, no digest bound.
  const stale = await t.post('/inbox/edit', { ...base, expected_digest: '0'.repeat(64), content: 'Unsaved <i>copy</i> text' });
  assert.equal(stale.status, 409);
  const staleHtml = await stale.text();
  assert.doesNotMatch(staleHtml, /action="\/inbox\/edit"/);
  assert.doesNotMatch(staleHtml, /name="expected_digest"/);
  assert.match(staleHtml, /<label for="edit-text-copy">Submitted text \(read-only copy\)<\/label>/);
  assert.match(staleHtml, /<textarea[^>]*id="edit-text-copy"[^>]*readonly[^>]*>Unsaved &#60;i&#62;copy&#60;\/i&#62; text<\/textarea>/);
  assert.match(staleHtml, /Your text was not saved\./);

  // Post-commit signing failure: must NOT say not saved and must NOT offer resubmission.
  for (const [language, notSavedRe, labelRe] of [
    ['en', /not saved/i, /Submitted text \(read-only copy\)/],
    ['it', /non è stato salvato/i, /Testo inviato \(copia in sola lettura\)/]
  ]) {
    const routes = new Map();
    inbox.mount({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, {
      language, csrf: 'csrf-tok', presenceOnly: false, db: t.db, errors,
      principal: async () => ownerPrincipal({ collections: ['shared'] }),
      actions: {
        inboxEdit: async () => ({ ok: false, code: 'SIGNING_FAILED_AFTER_COMMIT', status: 500, message: 'Saved edit.keep (v1), but signing failed (SIGNING_FAILED); the record is unsigned and is not a pending proposal. No automatic retry was performed.' })
      },
      render: (opts, init = {}) => ({ ...opts, status: init.status ?? 200 })
    });
    const form = new URLSearchParams({ ...base, content: 'Saved unsigned text' });
    const res = await routes.get('POST /inbox/edit')({ form });
    assert.equal(res.status, 500);
    assert.doesNotMatch(res.body, notSavedRe);
    assert.doesNotMatch(res.body, /action="\/inbox\/edit"/);
    assert.match(res.body, labelRe);
    assert.match(res.body, /<textarea[^>]*readonly[^>]*>Saved unsigned text<\/textarea>/);
  }
});

test('inboxApprove and inboxEdit expose non-enumerable fact metadata for tracing', async () => {
  const a = await t.propose('trace.approve', 'Approve trace');
  const ra = await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: a.proposal_id, expected_digest: a.digest });
  assert.deepEqual(ra, { ok: true, outcome: 'saved' });
  assert.deepEqual(ra.fact, { collection: 'shared', id: 'trace.approve' });

  const b = await t.propose('trace.edit', 'Before edit');
  const rb = await inboxEdit(t.db, owner, { collection: 'shared', proposal_id: b.proposal_id, expected_digest: b.digest, content: 'After edit' });
  assert.deepEqual(rb, { ok: true, outcome: 'edited' });
  assert.deepEqual(rb.fact, { collection: 'shared', id: 'trace.edit' });
});

test('approving a deletion redirects with deleted/deleted_unsigned notice and fact link; inboxApprove carries non-enumerable operation', async () => {
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.notice', content: 'To be deleted.', expected_version: 0 });
  const p = await t.call('propose_fact', { collection: 'shared', fact_id: 'del.notice', operation: 'delete', expected_version: 1 });
  const res = await approve(p);
  assert.equal(res.status, 303);
  const url = location(res);
  assert.equal(url.pathname, '/inbox');
  assert.equal(url.searchParams.get('notice'), 'deleted');
  assert.equal(url.searchParams.get('fact_collection'), 'shared');
  assert.equal(url.searchParams.get('fact_id'), 'del.notice');
  const page = await (await t.get(url.pathname + url.search)).text();
  assert.match(page, /Fact marked as deleted\. Its ID can never be reused\. <a href="\/library\/fact\/shared\/del\.notice">del\.notice<\/a>/);

  // Direct action exposes non-enumerable operation for both put and delete.
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'del.op', content: 'Another.', expected_version: 0 });
  const pd = await t.call('propose_fact', { collection: 'shared', fact_id: 'del.op', operation: 'delete', expected_version: 1 });
  const rd = await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: pd.proposal_id, expected_digest: pd.digest });
  assert.deepEqual(rd, { ok: true, outcome: 'saved' });
  assert.equal(rd.operation, 'delete');
  assert.equal(Object.getOwnPropertyDescriptor(rd, 'operation')?.enumerable, false);
  const pp = await t.propose('put.op', 'Hello');
  const rp = await inboxApprove(t.db, owner, { collection: 'shared', proposal_id: pp.proposal_id, expected_digest: pp.digest });
  assert.equal(rp.operation, 'put');
  assert.equal(Object.getOwnPropertyDescriptor(rp, 'operation')?.enumerable, false);

  // Unsigned deletion uses deleted_unsigned with the fact link.
  const routes = new Map();
  inbox.mount({ get: (p2, h) => routes.set(`GET ${p2}`, h), post: (p2, h) => routes.set(`POST ${p2}`, h) }, {
    language: 'en', csrf: 'csrf-tok', presenceOnly: false, db: t.db, errors,
    principal: async () => ownerPrincipal({ collections: ['shared'] }),
    actions: {
      inboxApprove: async () => {
        const out = { ok: true, outcome: 'saved', signing_warning: 'unsigned' };
        Object.defineProperty(out, 'fact', { value: { collection: 'shared', id: 'del.unsigned' }, enumerable: false });
        Object.defineProperty(out, 'operation', { value: 'delete', enumerable: false });
        return out;
      }
    },
    render: (opts, init = {}) => ({ ...opts, status: init.status ?? 200 })
  });
  const unsignedRes = await routes.get('POST /inbox/approve')({ form: new URLSearchParams({ collection: 'shared', proposal_id: 'p1', expected_digest: 'a'.repeat(64) }) });
  assert.equal(unsignedRes.status, 303);
  assert.equal(unsignedRes.headers.get('location'), '/inbox?notice=deleted_unsigned&fact_collection=shared&fact_id=del.unsigned');
});

test('reject notice names the fact as plain text, not a link, in both languages', async () => {
  const p = await t.propose('rej.plain', 'To be rejected');
  const res = await t.post('/inbox/reject', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(res.status, 303);
  const url = location(res);
  assert.equal(url.searchParams.get('notice'), 'rejected');
  assert.equal(url.searchParams.get('fact_collection'), 'shared');
  assert.equal(url.searchParams.get('fact_id'), 'rej.plain');
  const en = await (await t.get(url.pathname + url.search)).text();
  assert.match(en, /<p class="notice" role="status">Proposal rejected\. rej\.plain<\/p>/);
  assert.doesNotMatch(en, /href="\/library\/fact\/shared\/rej\.plain"/);
  const it = await (await t.get(url.pathname + url.search, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(it, /<p class="notice" role="status">Proposta rifiutata\. rej\.plain<\/p>/);
  assert.doesNotMatch(it, /href="\/library\/fact\/shared\/rej\.plain"/);
});

test('Inbox collection filter is preserved through approve, edit, reject, approve-all and Back to Inbox, and ignores invalid values', async () => {
  const a = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep1', operation: 'put', expected_version: 0, content: 'One', source: 's' });
  const b = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep2', operation: 'put', expected_version: 0, content: 'Two', source: 's' });
  const c = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep3', operation: 'put', expected_version: 0, content: 'Three', source: 's' });
  await t.propose('sh.other', 'Shared proposal');
  const filtered = await (await t.get('/inbox?collection=aurora')).text();
  assert.match(filtered, /name="return_collection" value="aurora"/);
  // Check approve-all carries return_collection separate from collection.
  assert.match(filtered, /action="\/inbox\/approve-all"><input type="hidden" name="csrf" value="[^"]+"><input type="hidden" name="collection" value="aurora"><input type="hidden" name="return_collection" value="aurora">/);

  // Approve keeps filter.
  const rApp = await t.post('/inbox/approve', { collection: 'aurora', proposal_id: a.proposal_id, expected_digest: a.digest, return_collection: 'aurora' });
  assert.equal(location(rApp).searchParams.get('collection'), 'aurora');
  // Edit keeps filter.
  const rEdit = await t.post('/inbox/edit', { collection: 'aurora', proposal_id: b.proposal_id, expected_digest: b.digest, content: 'Two edited', return_collection: 'aurora' });
  assert.equal(location(rEdit).searchParams.get('collection'), 'aurora');
  // Reject keeps filter.
  const rRej = await t.post('/inbox/reject', { collection: 'aurora', proposal_id: c.proposal_id, return_collection: 'aurora' });
  assert.equal(location(rRej).searchParams.get('collection'), 'aurora');
  // Failed action "Back to Inbox" link keeps filter.
  const rFail = await t.post('/inbox/approve', { collection: 'aurora', proposal_id: a.proposal_id, expected_digest: '0'.repeat(64), return_collection: 'aurora' });
  assert.equal(rFail.status, 409);
  assert.match(await rFail.text(), /<a class="button button-outline" href="\/inbox\?collection=aurora">Back to Inbox<\/a>/);
  // Failed edit retry form also keeps return_collection.
  const d = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep4', operation: 'put', expected_version: 0, content: 'Four', source: 's' });
  const rInv = await t.post('/inbox/edit', { collection: 'aurora', proposal_id: d.proposal_id, expected_digest: d.digest, content: '   ', return_collection: 'aurora' });
  assert.equal(rInv.status, 400);
  const invHtml = await rInv.text();
  assert.match(invHtml, /name="return_collection" value="aurora"/);
  assert.match(invHtml, /href="\/inbox\?collection=aurora">Back to Inbox<\/a>/);
  // Approve-all keeps return_collection (even when different from the proposal's collection).
  const e = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep5', operation: 'put', expected_version: 0, content: 'Five', source: 's' });
  const rBulk = await t.post('/inbox/approve-all', { collection: 'aurora', return_collection: 'shared' }, { items: [`${d.proposal_id}:${d.digest}`, `${e.proposal_id}:${e.digest}`] });
  assert.equal(location(rBulk).searchParams.get('collection'), 'shared');
  // Invalid return_collection is ignored.
  const f = await t.call('propose_fact', { collection: 'aurora', fact_id: 'au.keep6', operation: 'put', expected_version: 0, content: 'Six', source: 's' });
  const rBad = await t.post('/inbox/reject', { collection: 'aurora', proposal_id: f.proposal_id, return_collection: 'nope' });
  assert.equal(location(rBad).searchParams.get('collection'), null);
});

test('update cards show was:/prima: only for changed source, valid_from, expires_at and links', async () => {
  await saveFactDirect(t.db, owner, {
    collection: 'shared', fact_id: 'meta.changed', content: 'Old text.', expected_version: 0,
    source: 'old <b>src</b>', valid_from: '2026-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z',
    links: [{ type: 'depends_on', target_id: 'dep.a' }]
  });
  await t.call('propose_fact', {
    collection: 'shared', fact_id: 'meta.changed', operation: 'put', expected_version: 1,
    content: 'New text.', source: 'new src', valid_from: '2026-02-01T01:02:03Z', expires_at: null,
    links: [{ type: 'supersedes', target_id: 'dep.b' }]
  });
  await saveFactDirect(t.db, owner, {
    collection: 'shared', fact_id: 'meta.same', content: 'Same meta.', expected_version: 0,
    source: 'same src', valid_from: '2026-01-01T00:00:00.000Z',
    links: [{ type: 'depends_on', target_id: 'dep.a' }]
  });
  await t.call('propose_fact', {
    collection: 'shared', fact_id: 'meta.same', operation: 'put', expected_version: 1,
    content: 'Changed text only.', source: 'same src', valid_from: '2026-01-01T00:00:00.000Z',
    links: [{ type: 'depends_on', target_id: 'dep.a' }]
  });
  await t.propose('meta.new', 'Brand new fact.');

  const en = await (await t.get('/inbox')).text();
  const it = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();

  // New fact shows "new fact" / "nuovo fatto" instead of "from v0".
  assert.match(en, /<dt>Version<\/dt><dd>new fact<\/dd>/);
  assert.match(it, /<dt>Versione<\/dt><dd>nuovo fatto<\/dd>/);
  assert.doesNotMatch(en, /from v0/);

  // Changed card shows escaped old values and Links row.
  const changedEn = en.slice(en.indexOf('meta.changed'), en.indexOf('meta.same'));
  assert.match(changedEn, /new src <span class="muted small">\(was: old &#60;b&#62;src&#60;\/b&#62;\)<\/span>/);
  assert.match(changedEn, /2026-02-01T01:02:03\.000Z<\/time> <span class="muted small">\(was: <time datetime="2026-01-01T00:00:00\.000Z">2026-01-01 00:00 UTC<\/time>\)<\/span>/);
  assert.match(changedEn, /No expiry <span class="muted small">\(was: <time datetime="2027-01-01T00:00:00\.000Z">2027-01-01 00:00 UTC<\/time>\)<\/span>/);
  assert.match(changedEn, /<dt>Links<\/dt><dd>supersedes -&gt; dep\.b <span class="muted small">\(was: depends_on -&gt; dep\.a\)<\/span><\/dd>/);

  const changedIt = it.slice(it.indexOf('meta.changed'), it.indexOf('meta.same'));
  assert.match(changedIt, /\(prima: old &#60;b&#62;src&#60;\/b&#62;\)/);
  assert.match(changedIt, /Nessuna scadenza <span class="muted small">\(prima: /);
  assert.match(changedIt, /<dt>Link<\/dt><dd>supersedes -&gt; dep\.b <span class="muted small">\(prima: depends_on -&gt; dep\.a\)<\/span><\/dd>/);

  // Unchanged metadata card shows no was:/prima: and no Links row.
  const sameEn = en.slice(en.indexOf('meta.same'), en.indexOf('meta.new'));
  assert.doesNotMatch(sameEn, /\(was:/);
  assert.doesNotMatch(sameEn, /<dt>Links<\/dt>/);
});

test('blocked cards localise all known listPending problem strings and mark unknown strings lang="en"', async () => {
  const routes = new Map();
  const base = {
    collection: 'shared', digest: 'a'.repeat(64), creator: 'connection:test',
    created_at_ms: Date.now(), expires_at_ms: Date.now() + 60000, current: null, suggestions: null,
    command: { fact_id: 'blk.f', operation: 'put', expected_version: 1, content: 'x', source: 's', valid_from: '2026-01-01T00:00:00Z' }
  };
  const makePage = async (language, problem, operation = 'put') => {
    routes.clear();
    inbox.mount({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, {
      language, csrf: 'csrf-tok', presenceOnly: false, db: t.db, errors,
      principal: async () => ownerPrincipal({ collections: ['shared'] }),
      readModel: {
        inboxModel: async () => ({
          collections: ['shared'],
          items: [{ ...base, id: 'p_blk', problem, command: { ...base.command, operation } }]
        })
      },
      render: (opts, init = {}) => ({ ...opts, status: init.status ?? 200 })
    });
    return (await routes.get('GET /inbox')({ url: new URL('http://127.0.0.1:43210/inbox') })).body;
  };

  assert.match(await makePage('en', 'this ID was deleted and cannot be rewritten'), /This ID was deleted and cannot be rewritten\. Reject it\./);
  assert.doesNotMatch(await makePage('en', 'this ID was deleted and cannot be rewritten'), /propose it again/);
  assert.match(await makePage('it', 'this ID was deleted and cannot be rewritten'), /Questo ID è stato eliminato e non può essere riscritto\. Rifiutala\./);
  assert.doesNotMatch(await makePage('it', 'this ID was deleted and cannot be rewritten'), /riproporla/);

  assert.match(await makePage('en', 'starts from version 1, but the current version is 3'), /Starts from version 1, but the current version is 3\. Reject it and ask the assistant to propose it again\./);
  assert.match(await makePage('it', 'starts from version 1, but the current version is 3'), /Parte dalla versione 1, ma la versione corrente è 3\. Rifiutala e chiedi all’assistente di riproporla\./);

  assert.match(await makePage('en', 'there is no fact to delete', 'delete'), /There is no fact to delete\. Reject it and ask the assistant to propose it again\./);
  assert.match(await makePage('it', 'there is no fact to delete', 'delete'), /Non esiste alcun fatto da eliminare\. Rifiutala e chiedi all’assistente di riproporla\./);

  assert.match(await makePage('it', 'some unknown <b>problem</b>'), /<span lang="en">some unknown &#60;b&#62;problem&#60;\/b&#62;<\/span>/);
});

test('Inbox shows a compact jump nav only when more than 3 proposals are waiting, marking deletions', async () => {
  await t.propose('jump.1', 'One');
  await t.propose('jump.2', 'Two');
  await t.propose('jump.3', 'Three');
  const three = await (await t.get('/inbox')).text();
  assert.doesNotMatch(three, /class="inbox-jump"/);

  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'jump.del', content: 'Delete me.', expected_version: 0 });
  const delP = await t.call('propose_fact', { collection: 'shared', fact_id: 'jump.del', operation: 'delete', expected_version: 1 });
  const en = await (await t.get('/inbox')).text();
  const it = await (await t.get('/inbox', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
  assert.match(en, /<h2>Waiting \(4\)<\/h2>\s*<nav class="inbox-jump" aria-label="Proposals waiting">/);
  assert.match(en, new RegExp(`<a href="#p-${delP.proposal_id}-h">jump\\.del <span class="muted">\\(deletion\\)<\\/span><\\/a>`));
  assert.match(it, /<h2>In attesa \(4\)<\/h2>\s*<nav class="inbox-jump" aria-label="Proposte in attesa">/);
  assert.match(it, new RegExp(`<a href="#p-${delP.proposal_id}-h">jump\\.del <span class="muted">\\(eliminazione\\)<\\/span><\\/a>`));
  // Bulk button stays at the end, after the last card.
  assert.ok(en.lastIndexOf('class="inbox-jump"') < en.indexOf('action="/inbox/approve-all"'));
  assert.ok(en.lastIndexOf('<article class="panel"') < en.indexOf('action="/inbox/approve-all"'));
});

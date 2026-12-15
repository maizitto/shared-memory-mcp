/** Context Builder: budget, verbatim facts, copy markup, escaping, no writes. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as context from '../../local/studio/pages/context.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
beforeEach(async () => { t = await studio({ pages: [context] }); });
afterEach(async () => { await t.cleanup(); });
const save = (id, content, extra = {}) => saveFactDirect(t.db, owner, { collection: 'shared', fact_id: id, content, expected_version: 0, ...extra });
const preText = html => /<pre id="context-text"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
const decode = text => text.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

test('first visit shows the form with the default budget and no result', async () => {
  const html = await (await t.get('/context')).text();
  assert.match(html, /name="budget" value="2000"/);
  assert.match(html, /Choose a collection/);
  assert.doesNotMatch(html, /id="context-text"/);
  assert.match(html, /aria-current="page">Context/);
});

test('with a budget: whole verbatim facts, statistics, copy button with a label and no-JS fallback', async () => {
  await save('ctx.a', 'Prefers dark mode in every editor.');
  await save('ctx.b', 'Weekly review is on Friday afternoon.');
  const res = await t.get('/context?collection=shared&topic=&budget=2000');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<dt>Estimated tokens<\/dt><dd>\d+<small class="muted"> \/ 2000/);
  assert.match(html, /<dt>Included<\/dt><dd>2<small class="muted"> of 2/);
  const text = decode(preText(html));
  assert.match(text, /shared_memory_data/);
  assert.match(text, /Prefers dark mode in every editor\./);
  assert.match(text, /Weekly review is on Friday afternoon\./);
  assert.match(html, /<button type="button"[^>]*data-copy-target="context-text"[^>]*aria-label="Copy the context text to the clipboard"[^>]* hidden>/, 'copy needs JS and is hidden without it');
  assert.match(html, /<pre id="context-text" tabindex="0" aria-label="Context text">/);
  assert.match(html, /within budget/);
  assert.match(html, /characters ÷ 4/);
});

test('a tight budget leaves facts out whole; repeated facts are removed; nothing is cut', async () => {
  const long = 'Long fact number one: ' + 'alpha beta gamma delta '.repeat(100);
  await save('big.one', long);
  await save('big.two', 'Short second fact about tea.');
  await save('twin.a', 'The weekly review happens on Friday afternoon at the office.');
  await save('twin.b', 'The weekly review happens on Friday afternoon at the office.');
  const html = await (await t.get('/context?collection=shared&budget=300')).text();
  const text = decode(preText(html));
  assert.ok(Math.ceil(text.length / 4) <= 300 + 20, 'within the estimate');
  assert.match(html, /Left out for budget \(\d+\)/);
  assert.match(html, /Repeated facts removed \(1\)/);
  assert.match(html, /<ul class="content-list">/);
  assert.doesNotMatch(text, /Long fact number one/, 'a fact that does not fit is left out, never truncated');
});

test('empty budget gives the legacy text; no facts gives a clear result', async () => {
  const empty = await (await t.get('/context?collection=shared&topic=&budget=')).text();
  assert.match(empty, /No budget: this is the legacy text/);
  assert.match(decode(preText(empty)), /No approved facts yet/);
  await save('legacy.one', 'Legacy fact text.');
  assert.match(decode(preText(await (await t.get('/context?collection=shared&budget=')).text())), /Legacy fact text\./);
});

test('topic search and degraded Ollama configuration still produce a lexical result', async () => {
  await save('tea.fact', 'Prefers green tea in the afternoon.');
  await save('gym.fact', 'Gym on Tuesday mornings.');
  const html = await (await t.get('/context?collection=shared&topic=tea&budget=2000')).text();
  assert.match(decode(preText(html)), /green tea/);
  assert.doesNotMatch(decode(preText(html)), /Gym on Tuesday/);
  const down = await studio({ pages: [context], ollamaModel: 'embed-test', fetchImpl: async () => { throw new Error('offline'); } });
  try {
    await saveFactDirect(down.db, owner, { collection: 'shared', fact_id: 'tea.fact', content: 'Prefers green tea in the afternoon.', expected_version: 0 });
    const res = await down.get('/context?collection=shared&topic=tea&budget=2000');
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(decode(preText(body)), /green tea/);
    assert.match(decode(preText(body)), /Semantic search unavailable/);
  } finally { await down.cleanup(); }
});

test('invalid budget or topic is 400 with a message; GET does not write; escaping holds', async () => {
  const before = await t.snapshot();
  for (const q of ['budget=199', 'budget=32001', 'budget=abc', 'budget=1.5', 'topic=a', 'budget=2000&budget=300']) {
    const res = await t.get('/context?collection=shared&' + q);
    assert.equal(res.status, 400, q);
    assert.match(await res.text(), /budget is an integer|Search text must be|Check the form/);
  }
  await save('xss.fact', XSS, { source: XSS });
  const html = await (await t.get('/context?collection=shared&budget=2000')).text();
  assertNoRawXss(assert, html);
  assert.doesNotMatch(html, /<\/shared_memory_data>/);
  assertNoRawXss(assert, await (await t.get('/context?topic=' + encodeURIComponent(XSS))).text());
  assert.notEqual(await t.snapshot(), before, 'the only change is the fact saved by this test');
  const again = await t.snapshot();
  await t.get('/context?collection=shared&budget=2000');
  assert.equal(await t.snapshot(), again);
  assert.equal((await t.post('/context', {})).status, 405);
});

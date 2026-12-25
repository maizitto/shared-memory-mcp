/** Partial results say which topic words of the question each fact contains. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { createLocalKey, loadLocalSigner } from '../../local/keys.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import { studio } from './studio-testkit.mjs';
import { searchFacts } from '../../src/memory/search.mjs';

let dir, db, context;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'matched-words-')); db = await openLocalDb(join(dir, 'memory.db')); context = createLocalContext(db); });
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const save = (fact_id, content, source = 'invented note') => setFactDirect(db, { collection: 'shared', fact_id, content, source }, ownerPrincipal(), { unsigned: true });
const search = async (query, ctx = context) => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'search_facts', arguments: { collection: 'shared', query } } }), ctx)).result.structuredContent;
const words = found => Object.fromEntries(found.candidates.map(c => [c.id, c.retrieval.matched_words]));
const assertNoWords = found => {
  assert.equal(Object.hasOwn(found, 'query_words'), false);
  for (const c of found.candidates) assert.equal(Object.hasOwn(c.retrieval, 'matched_words'), false);
};

test('English: each partial result lists its matched words in question order', async () => {
  await save('aurora.runner', 'The runner for Aurora is vitest.');
  await save('borealis.schedule', 'Borealis follows a weekly schedule.');
  const found = await search('which schedule and runner does Aurora deployment use tomorrow');
  assert.equal(found.match, 'partial');
  assert.deepEqual(found.query_words, ['schedule', 'runner', 'aurora', 'deployment', 'use', 'tomorrow']);
  assert.deepEqual(words(found), { 'aurora.runner': ['runner', 'aurora'], 'borealis.schedule': ['schedule'] });
  assert.match(found.note, /matched_words/);
});

test('Italian: accented and apostrophe spellings are reported as the search normalises them', async () => {
  await save('viaggio.meta', 'La città scelta è Borgoverde.');
  for (const city of ['città', "citta'", 'CITTÀ']) {
    const found = await search(`qual è il programma della gita nella ${city} domani`);
    assert.deepEqual(found.query_words, ['qual', 'programma', 'gita', 'citta', 'domani'], city);
    assert.deepEqual(words(found), { 'viaggio.meta': ['citta'] }, city);
  }
  const apostrophe = await search("dov'e' il programma della citta domani");
  assert.ok(!apostrophe.query_words.includes('e'));
  assert.deepEqual(words(apostrophe), { 'viaggio.meta': ['citta'] });
});

test('a word repeated in the question or in the fact is listed once', async () => {
  await save('aurora.bench', 'Lantern tests, lantern builds, lantern releases.');
  const found = await search('lantern schedule lantern deployment tomorrow');
  assert.deepEqual(found.query_words, ['lantern', 'schedule', 'deployment', 'tomorrow']);
  assert.deepEqual(words(found), { 'aurora.bench': ['lantern'] });
});

test('a word found only in the fact ID or only in the source counts', async () => {
  await save('zephyr.item', 'An invented entry.');
  await save('plain.item', 'Another invented entry.', 'harbour ledger');
  const found = await search('zephyr harbour departure timetable tomorrow');
  assert.deepEqual(words(found), { 'zephyr.item': ['zephyr'], 'plain.item': ['harbour'] });
});

test('strict results, empty results and searches without partialFallback carry no new fields', async () => {
  await save('aurora.runner', 'The runner for Aurora is vitest.');
  const strict = await search('Aurora runner');
  assert.equal(strict.candidates.length, 1); assertNoWords(strict);
  const empty = await search('completely unrelated lighthouse question');
  assert.deepEqual(empty.candidates, []); assertNoWords(empty);
  const args = { collection: 'shared', query: 'which schedule does Aurora deployment use tomorrow' };
  const off = await searchFacts(db, context.principal, args, { defaultSearchMode: 'lexical' });
  assert.deepEqual(off.candidates, []); assertNoWords(off);
});

test('the fields survive the advisory attestation pass', async () => {
  await save('aurora.runner', 'The runner for Aurora is vitest.');
  const found = await search('which schedule does Aurora deployment use tomorrow', createLocalContext(db, { attestationMode: 'advisory' }));
  assert.deepEqual(found.query_words, ['schedule', 'aurora', 'deployment', 'use', 'tomorrow']);
  assert.deepEqual(words(found), { 'aurora.runner': ['aurora'] });
});

const question = 'which schedule does Aurora deployment use tomorrow';

test('strict mode: query_words is removed when every partial candidate is withheld', async () => {
  await save('aurora.runner', 'The runner for Aurora is vitest.');
  const found = await search(question, createLocalContext(db, { attestationMode: 'strict' }));
  assert.deepEqual(found.candidates, []);
  assert.equal(found.tampered_blocked_count, 1);
  assert.equal(found.match, undefined);
  assertNoWords(found);
});

test('strict mode: query_words stays when only some partial candidates are withheld', async () => {
  const keysDir = join(dir, 'keys');
  await createLocalKey(db, { keysDir, label: 'fictional key' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'aurora.runner', content: 'The runner for Aurora is vitest.', source: 'invented note' }, ownerPrincipal(), { signer: await loadLocalSigner({ keysDir }) });
  await save('borealis.schedule', 'Borealis follows a weekly schedule.');
  const found = await search(question, createLocalContext(db, { attestationMode: 'strict' }));
  assert.equal(found.match, 'partial'); assert.equal(found.tampered_blocked_count, 1);
  assert.deepEqual(found.query_words, ['schedule', 'aurora', 'deployment', 'use', 'tomorrow']);
  assert.deepEqual(words(found), { 'aurora.runner': ['aurora'] });
});

test('Studio Inspector shows the matched words in English and Italian, only for partial candidates', async () => {
  const s = await studio({ pages: [inspector] });
  try {
    await setFactDirect(s.db, { collection: 'shared', fact_id: 'aurora.runner', content: 'The runner for Aurora is vitest.', source: 'invented note' }, ownerPrincipal(), { unsigned: true });
    for (const [label, headers] of [['Matched words', {}], ['Parole trovate', { cookie: `${s.cookie}; sm_studio_language=it` }]]) {
      const page = async q => (await s.post('/inspector', { collection: 'shared', q, mode: 'lexical' }, { headers })).text();
      assert.match(await page(question), new RegExp(`<dt>${label}</dt><dd><span class="mono">aurora</span></dd>`), label);
      assert.ok(!(await page('Aurora runner')).includes(label), label);
    }
  } finally { await s.cleanup(); }
});

// The tokeniser never yields markup, so the page is rendered directly with a hostile word.
test('Studio Inspector escapes matched words', async () => {
  for (const language of ['en', 'it']) {
    let post;
    inspector.mount({ get: () => {}, post: (path, handler) => { post = handler; } }, {
      language, csrf: 'token', db: null, ollama: () => undefined, principal: async () => ownerPrincipal(), render: page => page.body,
      readModel: { inspectorModes: () => ['lexical'], inspectorHybridStatus: () => '', inspectorModel: async () => ({ publish: () => ({ collection: 'shared', query: 'q', mode: 'lexical',
        search: { candidates: [{ id: 'note.one', version: 1, retrieval: { channels: ['lexical'], matched_words: ['<img src=x>"'] } }] } }) }) },
    });
    const html = await post({ form: new URLSearchParams({ collection: 'shared', q: 'q' }) });
    assert.ok(!html.includes('<img src=x'), language);
    assert.match(html, /<span class="mono">&#60;img src=x&#62;/, language);
  }
});

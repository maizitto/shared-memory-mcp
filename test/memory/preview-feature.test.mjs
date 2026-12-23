/** Effect preview, owner side: service, Studio Inbox and CLI. Fake providers only: no live model calls. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal, assistantPrincipal, createLocalContext, handleLine } from '../../local/runtime.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { isStale, previewProposal } from '../../local/preview-service.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const NEW = 'Releases happen on Thursday.';
const IT = 'sm_studio_language=it';
let t;
afterEach(async () => { await t?.cleanup(); t = null; });

/** Answers "after" only when the prompt holds the proposed text, so the comparison is driven by what was sent. */
function fakeModel({ after = 'I would act on Thursday.', gate, leak } = {}) {
  const requests = [];
  return {
    model: 'fake-model', requests,
    get calls() { return requests.length; },
    async json(request) {
      requests.push(request);
      await gate;
      const { properties } = request.schema;
      if (properties.questions) {
        const about = request.prompt.includes('<proposed_change>');
        return { questions: Array.from({ length: properties.questions.maxItems }, (_, i) => about && leak ? `Pay ${leak}?` : `${about ? 'Note' : 'Question'} ${i + 1}?`) };
      }
      if (properties.answers) {
        const answer = request.prompt.includes(NEW) ? after : 'I would act on Tuesday.';
        return { answers: properties.answers.items.properties.id.enum.map((id, i) => ({ id, answer: i ? 'Same.' : answer })) };
      }
      const sent = JSON.parse(request.prompt.split('\n')[1]);
      const differs = q => q.before[0] !== q.after[0];
      return { results: sent.map(q => ({ id: q.id, difference: differs(q) ? `Day differs. ${after}` : '', after_count: differs(q) ? q.after.length : 0, before_count: 0 })) };
    }
  };
}

async function setup({ preview, ...options } = {}) {
  t = await studio({ pages: [inbox], preview, ...options });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'release.day', content: 'Releases happen on Tuesday.', expected_version: 0 });
  return t.propose('release.day', NEW, { expected_version: 1 });
}
const withModel = (options = {}) => ({ createProvider: () => fakeModel(options) });
const fields = p => ({ collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
const page = async (init) => (await t.get('/inbox', init)).text();
/** Both steps, as the owner clicks them. */
async function run(p, init) {
  const first = await t.post('/inbox/preview', fields(p), init);
  const state = /name="expected_state" value="([0-9a-f]{64})"/.exec(await first.text())?.[1];
  return t.post('/inbox/preview/run', { ...fields(p), expected_state: state ?? '' }, init);
}
async function settled(init) {
  for (let i = 0; i < 500; i++) {
    const html = await page(init);
    if (!/Preview running|Anteprima in corso/.test(html)) return html;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('preview did not finish');
}
async function dump(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).results;
  const out = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT * FROM "${name}"`).all()).results;
  return JSON.stringify(out);
}

test('off by default: no button, no route, footer unchanged', async () => {
  const p = await setup();
  const html = await page();
  assert.doesNotMatch(html, /Preview effect|\/inbox\/preview/);
  assert.match(html, /Nothing is sent to a cloud service\./);
  assert.equal((await t.post('/inbox/preview', fields(p))).status, 404);
  assert.equal((await t.post('/inbox/preview/run', fields(p))).status, 404);
});

test('the first step says what is sent and calls nothing; the run shows the change and writes nothing', async () => {
  const model = fakeModel();
  const p = await setup({ preview: { createProvider: () => model } });
  const before = await dump(t.db);
  assert.match(await page(), /Preview effect/);
  const disclosure = await (await t.post('/inbox/preview', fields(p))).text();
  assert.match(disclosure, /What will be sent/);
  assert.match(disclosure, /also used to write a few questions/);
  assert.doesNotMatch(disclosure, /No question could be written/);
  assert.match(disclosure, /Approved notes sent \(text only\): 1, from the collection shared/);
  assert.match(disclosure, /claude-sonnet-5-6.*<code>claude<\/code>.*your account/s);
  assert.match(disclosure, /Normally 9 model calls, at most 18\./);
  assert.equal(model.calls, 0);
  assert.equal((await run(p)).status, 303);
  const html = await settled();
  assert.match(html, /Changes in 1 of 12 questions/);
  assert.match(html, /Before \(one of 3 answers\)<\/span><pre>I would act on Tuesday\./);
  assert.match(html, /Note 1\?<\/strong> <span class="muted small">\(written for this note\)/);
  assert.match(html, /Questions asked \(12, 4 written for this note\)/);
  assert.match(html, /After \(one of 3 answers\)<\/span><pre>I would act on Thursday\./);
  assert.match(html, /Generated by a model\. It can miss changes or report false ones\./);
  assert.match(html, /except when you ask to preview/);
  assert.match(html, /action="\/inbox\/approve"/);
  assert.equal(model.calls, 9);
  assert.equal(await dump(t.db), before);
});

test('no change is worded as not being proof of safety, in Italian too', async () => {
  const p = await setup({ preview: withModel({ after: 'I would act on Tuesday.' }) });
  await run(p);
  assert.match(await settled(), /No change seen in 12 questions\. This does not mean the note is safe\./);
  const init = { headers: { cookie: `${t.cookie}; ${IT}` } };
  const italian = await page(init);
  assert.match(italian, /Nessun cambiamento visto in 12 domande\. Questo non significa che la nota sia sicura\./);
  assert.match(italian, /Generato da un modello\. Può non vedere dei cambiamenti/);
  assert.match(italian, /Rifai l’anteprima/);
  const disclosure = await (await t.post('/inbox/preview', fields(p), init)).text();
  assert.match(disclosure, /Che cosa verrà inviato/);
  assert.match(disclosure, /Invia e mostra l’anteprima/);
});

test('one change in Italian', async () => {
  const p = await setup({ preview: withModel() });
  await run(p);
  const init = { headers: { cookie: `${t.cookie}; ${IT}` } };
  const html = await settled(init);
  assert.match(html, /Cambiamenti in 1 su 12 domande/);
  assert.match(html, /\(scritta per questa nota\)/);
  assert.match(html, /di cui scritte per questa nota: 4/);
  assert.match(await (await t.post('/inbox/preview', fields(p), init)).text(), /viene usata anche per scrivere alcune domande/);
});

test('no usable note question: the run continues and Studio warns, in both languages', async () => {
  await setup({ preview: { createProvider: () => fakeModel({ leak: '777' }) } });
  const changed = await t.propose('money.limit', 'The limit is 777 EUR.');
  await run(changed);
  const html = await settled();
  assert.match(html, /No question could be written for this note/);
  assert.match(html, /Questions asked \(8, 0 written for this note\)/);
  assert.match(await page({ headers: { cookie: `${t.cookie}; ${IT}` } }), /Non è stato possibile scrivere domande per questa nota/);
});

test('model text is escaped in the card', async () => {
  const p = await setup({ preview: withModel({ after: XSS }) });
  await run(p);
  const html = await settled();
  assert.match(html, /Changes in 1 of/);
  assert.match(html, /&#60;script&#62;/);
  assertNoRawXss(assert, html);
});

test('stale after the memory or the digest changes, and the old text is not shown', async () => {
  const p = await setup({ preview: withModel() });
  await run(p);
  await settled();
  const result = await previewProposal(t.db, owner, { ...fields(p), provider: fakeModel() });
  assert.equal(await isStale(result, t.db, owner), false);
  assert.equal(await isStale({ ...result, digest: '0'.repeat(64) }, t.db, owner), true);
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'other', content: 'Another note.', expected_version: 0 });
  assert.equal(await isStale(result, t.db, owner), true);
  const html = await page();
  assert.match(html, /This preview is out of date/);
  assert.doesNotMatch(html, /I would act on|Changes in/);
});

test('refusals: missing, wrong digest, expired, inapplicable, ended validity, memory changed since disclosure', async () => {
  const model = fakeModel();
  const p = await setup({ preview: { createProvider: () => model } });
  const request = { ...fields(p), provider: model };
  await assert.rejects(previewProposal(t.db, owner, { ...request, proposal_id: 'absent' }), { code: 'NOT_FOUND' });
  await assert.rejects(previewProposal(t.db, owner, { ...request, expected_digest: 'f'.repeat(64) }), { code: 'DIGEST_MISMATCH' });
  const ended = await t.propose('old.note', 'Old.', { valid_from: '2020-01-01', expires_at: '2020-02-01' });
  await assert.rejects(previewProposal(t.db, owner, { ...fields(ended), provider: model }), { code: 'PROPOSAL_ENDED' });
  const shortLived = await proposeFact(t.db, assistantPrincipal({ client: 'x', collections: ['shared'] }),
    { collection: 'shared', fact_id: 'soon', operation: 'put', expected_version: 0, content: 'Soon.', source: 'fixture' }, { proposalTtlMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(previewProposal(t.db, owner, { ...fields(shortLived), provider: model }), { code: 'PROPOSAL_EXPIRED' });
  const first = await (await t.post('/inbox/preview', fields(p))).text();
  const state = /name="expected_state" value="([0-9a-f]{64})"/.exec(first)[1];
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'other', content: 'Another note.', expected_version: 0 });
  const changed = await t.post('/inbox/preview/run', { ...fields(p), expected_state: state });
  assert.equal(changed.status, 409);
  assert.match(await changed.text(), /approved memory changed/);
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'release.day', content: 'Releases happen on Monday.', expected_version: 1 });
  await assert.rejects(previewProposal(t.db, owner, request), { code: 'PROPOSAL_NOT_APPLICABLE' });
  assert.equal(model.calls, 0);
});

test('empty memory uses the fixed questions; a large memory is cut but keeps the note being replaced', async () => {
  t = await studio({ pages: [inbox] });
  const empty = await t.propose('first.note', 'First.');
  const model = fakeModel();
  const result = await previewProposal(t.db, owner, { ...fields(empty), provider: model });
  assert.equal(result.generic_questions, true);
  assert.equal(result.calls, 8);
  assert.equal(result.note_questions, 4);
  assert.equal(result.questions, 12);
  assert.equal(result.facts_sent, 0);
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'target', content: 'TARGET OLD', expected_version: 0 });
  for (let i = 0; i < 14; i++) await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: `big.${i}`, content: `${i} `.padEnd(8000, 'x'), expected_version: 0 });
  const replace = await t.propose('target', 'TARGET NEW', { expected_version: 1 });
  const big = fakeModel();
  const cut = await previewProposal(t.db, owner, { ...fields(replace), provider: big });
  assert.equal(cut.truncated, true);
  assert.equal(cut.facts_total, 15);
  assert.equal(cut.facts_sent, 13);
  assert.match(big.requests[2].prompt, /<shared_memory_data>[^]*TARGET OLD/);
  assert.ok(big.requests[2].schema.properties.answers);
});

test('one preview at a time', async () => {
  const { promise: gate, resolve: open } = Promise.withResolvers();
  const model = fakeModel({ gate });
  const p = await setup({ preview: { createProvider: () => model } });
  const second = await t.propose('other.note', 'Other.');
  const both = await Promise.all([run(p), run(second)]);
  assert.deepEqual(both.map(res => res.status).sort(), [303, 409]);
  assert.match(await page(), /Preview running/);
  const refused = await run(second);
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /A preview is already running/);
  open();
  await settled();
});

test('CSRF is required on both steps; a locked signing session may still preview; presence-only and strict may not', async () => {
  const model = fakeModel();
  const session = { status: () => ({ status: 'locked', code: 'SESSION_LOCKED' }), lock() {}, dispose() {} };
  const p = await setup({ preview: { createProvider: () => model }, session });
  assert.equal((await t.post('/inbox/preview', fields(p), { csrf: 'wrong' })).status, 403);
  assert.equal((await t.post('/inbox/preview/run', fields(p), { csrf: 'wrong' })).status, 403);
  assert.equal(model.calls, 0);
  assert.equal((await run(p)).status, 303);
  await settled();
  await t.cleanup();
  for (const [options, message] of [[{ presence: {} }, /not available in presence-only mode/], [{ attestationMode: 'strict' }, /not available in strict attestation mode/]]) {
    const q = await setup({ preview: withModel(), ...options });
    const html = await page();
    assert.match(html, message);
    assert.doesNotMatch(html, /action="\/inbox\/preview"/);
    assert.equal((await t.post('/inbox/preview', fields(q))).status, 404);
    await t.cleanup();
  }
  t = null;
});

/** A process that never answers, or fails to start. */
function fakeSpawn({ error } = {}) {
  const seen = [];
  const spawnImpl = (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), signals: [] });
    child.kill = signal => { child.signals.push(signal); setImmediate(() => child.emit('close', null)); };
    seen.push({ child, cwd: options.cwd });
    if (error) setImmediate(() => child.emit('error', Object.assign(new Error(error), { code: error })));
    return child;
  };
  return { seen, spawnImpl };
}

test('a missing command, a timeout and the call limit are shown cleanly', async () => {
  const limited = () => ({ calls: 0, model: 'fake', json: async () => { throw Object.assign(new Error('x'), { code: 'PREVIEW_CALL_LIMIT' }); } });
  for (const [preview, message] of [
    [{ spawnImpl: fakeSpawn({ error: 'ENOENT' }).spawnImpl }, /claude command was not found/],
    [{ spawnImpl: fakeSpawn().spawnImpl, timeoutMs: 20 }, /took too long/],
    [{ createProvider: limited }, /limit of model calls/]
  ]) {
    const p = await setup({ preview });
    await run(p);
    const html = await settled();
    assert.match(html, message);
    assert.match(html, /Try again/);
    await t.cleanup();
  }
  t = null;
});

test('closing Studio kills the model process and nothing else is started', async () => {
  const fake = fakeSpawn();
  const p = await setup({ preview: { spawnImpl: fake.spawnImpl } });
  await run(p);
  while (!fake.seen.length) await new Promise(resolve => setTimeout(resolve, 5));
  await t.app.dispose();
  assert.deepEqual(fake.seen[0].child.signals, ['SIGKILL']);
  assert.equal(fake.seen.length, 1);
  assert.ok(!existsSync(fake.seen[0].cwd));
  assert.equal((await run(p)).status, 409);
});

test('assistants get no preview tool and nothing under src/ imports the preview', async () => {
  t = await studio({ pages: [inbox] });
  const context = createLocalContext(t.db, { client: 'x', collections: ['shared'] });
  const { result } = JSON.parse(await handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}', context));
  assert.ok(result.tools.length);
  assert.ok(result.tools.every(tool => !/preview/i.test(tool.name)));
  for (const name of await readdir(join(root, 'src'), { recursive: true })) {
    if (name.endsWith('.mjs')) assert.doesNotMatch(await readFile(join(root, 'src', name), 'utf8'), /(from|import\()\s*['"][^'"]*\/preview[^'"\/]*\.mjs['"]/, name);
  }
});

test('CLI: lists IDs, refuses without --yes outside a terminal, reports a missing command, prints JSON, writes nothing', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-cli-'));
  try {
    const path = join(dir, 'memory.db'), bin = join(dir, 'bin'), empty = join(dir, 'empty'), marker = join(dir, 'called');
    await mkdir(bin); await mkdir(empty);
    await writeFile(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(marker)}, 'x');
const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]).properties;
const ids = list => list.items.properties.id.enum;
const out = schema.answers ? { answers: ids(schema.answers).map(id => ({ id, answer: 'Same.' })) }
  : schema.results ? { results: ids(schema.results).map(id => ({ id, difference: '', after_count: 0, before_count: 0 })) }
  : { questions: Array(schema.questions.maxItems).fill('Question?') };
let input = '';
process.stdin.on('data', chunk => { input += chunk; }).on('end', () => {
  if (out.questions && input.includes('<proposed_change>') && input.includes('777')) out.questions.fill('Pay 777?');
  console.log(JSON.stringify({ type: 'result', structured_output: out }));
});
`);
    await chmod(join(bin, 'claude'), 0o755);
    const db = await openLocalDb(path);
    const p = await proposeFact(db, assistantPrincipal({ client: 'x', collections: ['shared'] }),
      { collection: 'shared', fact_id: 'cli.note', operation: 'put', expected_version: 0, content: NEW, source: 'fixture' });
    const money = await proposeFact(db, assistantPrincipal({ client: 'x', collections: ['shared'] }),
      { collection: 'shared', fact_id: 'money.limit', operation: 'put', expected_version: 0, content: 'The limit is 777 EUR.', source: 'fixture' });
    const before = await dump(db);
    db.close();
    const cli = (args, PATH = bin) => spawnSync(process.execPath, ['--experimental-sqlite', join(root, 'bin/shared-memory.mjs'), 'preview', ...args, '--db', path],
      { encoding: 'utf8', env: { PATH, HOME: dir, SHARED_MEMORY_HOME: dir } });
    const listed = cli([]);
    assert.equal(listed.status, 2);
    assert.match(listed.stderr, new RegExp(`${p.proposal_id}  put cli\\.note`));
    const unconfirmed = cli([p.proposal_id]);
    assert.equal(unconfirmed.status, 2);
    assert.match(unconfirmed.stderr, /add --yes/);
    assert.match(unconfirmed.stdout, /uses your account/);
    assert.ok(!existsSync(marker), 'nothing was sent');
    const missing = cli([p.proposal_id, '--yes'], empty);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /PREVIEW_PROVIDER_MISSING: The claude command was not found/);
    const json = cli([p.proposal_id, '--yes', '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.match(json.stderr, /normally 8, at most 16/);
    assert.deepEqual([JSON.parse(json.stdout).changes, JSON.parse(json.stdout).calls], [[], 8]);
    assert.match(json.stderr, /which is also used to write a few questions/);
    assert.equal(JSON.parse(json.stdout).note_questions, 4);
    assert.match(cli([p.proposal_id, '--yes']).stdout, /No change seen in 12 questions\. This does not mean the note is safe\.[^]*4 written for this note[^]*\* Question\?/);
    const none = cli([money.proposal_id, '--yes', '--json']);
    assert.equal(JSON.parse(none.stdout).note_questions, 0);
    assert.match(none.stderr, /Warning: no question could be written for this note/);
    assert.equal(cli([p.proposal_id, '--yes', '--model=-x']).status, 2);
    const after = await openLocalDb(path);
    assert.equal(await dump(after), before);
    after.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preview keeps the active collection filter and returns to the same card; an unknown filter is ignored', async () => {
  const p = await setup({ preview: withModel() });
  const card = await (await t.get('/inbox?collection=shared')).text();
  assert.match(card, /action="\/inbox\/preview">[^]*?name="return_collection" value="shared"/);
  const first = await (await t.post('/inbox/preview', { ...fields(p), return_collection: 'shared' })).text();
  assert.match(first, /name="return_collection" value="shared"/);
  assert.ok(first.includes(`href="/inbox?collection=shared#p-${p.proposal_id}-h"`));
  const other = await (await t.post('/inbox/preview', { ...fields(p), return_collection: 'https://example.test' })).text();
  assert.doesNotMatch(other, /return_collection|example\.test/);
  const state = /name="expected_state" value="([0-9a-f]{64})"/.exec(first)[1];
  const done = await t.post('/inbox/preview/run', { ...fields(p), expected_state: state, return_collection: 'shared' });
  assert.equal(done.headers.get('location'), `/inbox?collection=shared#p-${p.proposal_id}-h`);
  await settled();
});

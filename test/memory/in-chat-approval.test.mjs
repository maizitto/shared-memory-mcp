/** In-chat approval: a fake MCP client talks to serveStdio over real database files. Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { serveStdio } from '../../local/stdio.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { listPending, approve, reject, setFactDirect } from '../../local/review.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { status } from '../../local/status.mjs';
import { exportCollection } from '../../src/memory/retention.mjs';
import { setCollectionCapacity } from '../../src/memory/ledger.mjs';
import { clientCanElicit, dialogMessage, plainText, readAnswer, rowCount, setInChat, signingAbsent } from '../../local/in-chat.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const owner = ownerPrincipal({ collections: ['shared'] });
const FORM = { elicitation: {} };
const APPROVE = { result: { action: 'accept', content: { decision: 'approve' } } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const put = (fact_id, content, extra = {}) => ({ fact_id, operation: 'put', expected_version: 0, content, source: 'fictional', ...extra });
const CLEAN = put('clean.a', 'Aurora releases on Monday.');

async function makeEnv(t, { on = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sm-inchat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { dir, dbPath: join(dir, 'memory.db'), keysDir: join(dir, 'keys') };
  await withDb(env, db => on ? setInChat(db, true) : undefined);
  return env;
}
async function withDb(env, fn) {
  const db = await openLocalDb(env.dbPath);
  try { return await fn(db); } finally { db.close(); }
}
const save = (env, fact_id, content, extra = {}) =>
  withDb(env, db => setFactDirect(db, { collection: 'shared', fact_id, content, ...extra }, owner, { unsigned: true }));
const state = (env, fact_id) => withDb(env, async db => ({
  version: db.raw.prepare('SELECT version FROM memory_facts WHERE id=?').get(fact_id)?.version ?? 0,
  waiting: (await listPending(db)).filter(p => p.command.fact_id === fact_id).length,
  unwritten: db.raw.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status='approved'").get().n,
  approvedBy: db.raw.prepare('SELECT approved_by FROM memory_approvals').all().map(row => row.approved_by)
}));

async function server(t, env, { capabilities = FORM, protocol = '2025-06-18', ...options } = {}) {
  const input = new PassThrough(), output = new PassThrough();
  const lines = [], waiters = new Set();
  createInterface({ input: output }).on('line', line => {
    lines.push({ line, message: JSON.parse(line) });
    for (const waiter of [...waiters]) waiter();
  });
  const done = serveStdio({ databasePath: env.dbPath, keysDir: env.keysDir, client: 'test-client', input, output, log: () => {}, ...options });
  const find = predicate => new Promise((resolve, rejectWait) => {
    const look = () => {
      const hit = lines.find(predicate);
      if (!hit) return false;
      clearTimeout(timer); waiters.delete(look); resolve(hit); return true;
    };
    const timer = setTimeout(() => { waiters.delete(look); rejectWait(new Error('no such line')); }, 5000);
    if (!look()) waiters.add(look);
  });
  let next = 0;
  const encode = message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
  const client = {
    lines, done, find, encode,
    write: text => input.write(text),
    send: message => input.write(encode(message)),
    asks: () => lines.filter(l => l.message.method === 'elicitation/create').map(l => l.message),
    replies: id => lines.filter(l => !l.message.method && l.message.id === id),
    reply: id => find(l => !l.message.method && l.message.id === id),
    ask: (seen = 0) => find(l => l.message.method === 'elicitation/create' && client.asks().indexOf(l.message) >= seen).then(l => l.message),
    request(method, params) { const id = ++next; client.send({ id, method, params }); return id; },
    tool(name, args) { return client.request('tools/call', { name, arguments: { collection: 'shared', ...args } }); },
    async result(id) { return (await client.reply(id)).message.result.structuredContent; },
    /** Propose and report which comes first: the dialog or the answer. */
    async propose(args) {
      const seen = client.asks().length;
      const id = client.tool('propose_fact', args);
      const first = await find(l => (!l.message.method && l.message.id === id)
        || (l.message.method === 'elicitation/create' && client.asks().indexOf(l.message) >= seen));
      return first.message.method ? { id, ask: first.message } : { id, data: first.message.result.structuredContent };
    },
    answer: (ask, response) => client.send({ id: ask.id, ...response }),
    async close() { input.end(); await done; }
  };
  t.after(() => client.close());
  await client.reply(client.request('initialize', { protocolVersion: protocol, capabilities, clientInfo: { name: 'fictional', version: '1' } }));
  return client;
}

/** One clean run proves the harness opens dialogs; each case then breaks exactly one thing. */
async function expectDialog(t, expected, { args = CLEAN, setup, during, ...options } = {}) {
  const env = await makeEnv(t);
  await setup?.(env);
  const client = await server(t, env, options);
  await during?.(env);
  const got = await client.propose(args);
  assert.equal(!!got.ask, expected, JSON.stringify(got.ask?.params.message ?? got.data));
  if (!expected && got.data) assert.equal('in_chat_review' in got.data, false);
  return { env, client, ...got };
}

test('a clean proposal opens a dialog with the specified request', async t => {
  const { ask, client, id } = await expectDialog(t, true);
  assert.equal(ask.params.message, 'Fact: clean.a (collection shared, new)\nNew text: Aurora releases on Monday.\nSource: fictional, proposed by test-client');
  assert.deepEqual(Object.keys(ask.params), ['message', 'requestedSchema']);
  assert.deepEqual(ask.params.requestedSchema, { type: 'object', properties: {
    decision: { type: 'string', enum: ['approve', 'reject'], title: 'Decision' },
    reason: { type: 'string', maxLength: 300, title: 'Reason if rejected (optional)' } }, required: ['decision'] });
  assert.match(ask.id, /^[0-9a-f-]{36}$/);
  assert.equal(client.replies(id).length, 0);
});

test('condition 1: setting, protocol version and capability', async t => {
  await expectDialog(t, false, { setup: env => withDb(env, db => setInChat(db, false)) });
  await expectDialog(t, false, { protocol: '2025-03-26' });
  await expectDialog(t, true, { protocol: '2025-11-25' });
  await expectDialog(t, false, { capabilities: {} });
  await expectDialog(t, false, { capabilities: { elicitation: { url: {} } } });
  const can = capabilities => clientCanElicit({ protocolVersion: '2025-06-18', capabilities });
  assert.equal(can({ elicitation: {} }), true);
  assert.equal(can({ elicitation: { form: {} } }), true);
  assert.equal(can({ elicitation: { form: {}, url: {} } }), true);
  for (const bad of [{}, null, [], { elicitation: null }, { elicitation: true }, { elicitation: [] }, { elicitation: { url: {} } },
    { elicitation: { form: true } }, { elicitation: { form: null } }, { elicitation: { other: {} } }]) assert.equal(can(bad), false, JSON.stringify(bad));
});

test('condition 2: only a successful pending put', async t => {
  await expectDialog(t, false, { setup: env => save(env, 'clean.a', 'Aurora releases on Monday.'),
    args: { fact_id: 'clean.a', operation: 'delete', expected_version: 1 } });
  await expectDialog(t, false, { args: put('clean.a', '') });
  await expectDialog(t, false, { args: put('bad id', 'Aurora') });
});

test('condition 3: any sign of signing, or any doubt about it', async t => {
  const keyName = `k-${'a'.repeat(24)}.json`;
  for (const name of [keyName, 'active.json', `${keyName}.123.tmp`]) {
    await expectDialog(t, false, { during: env => { mkdirSync(env.keysDir, { recursive: true, mode: 0o700 }); writeFileSync(join(env.keysDir, name), '{}', { mode: 0o600 }); } });
  }
  await expectDialog(t, false, { setup: env => withDb(env, db => db.raw.prepare(`INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms)
    VALUES('someone-else','k-1','ES256','{}','fictional',1)`).run()) });
  await expectDialog(t, false, { attestationMode: 'advisory' });

  const env = await makeEnv(t);
  await withDb(env, async db => {
    assert.equal(signingAbsent(db, env.keysDir, 'off'), true, 'no directory');
    mkdirSync(env.keysDir);
    writeFileSync(join(env.keysDir, 'notes.txt'), 'x');
    assert.equal(signingAbsent(db, env.keysDir, 'off'), true, 'no key files');
    assert.equal(signingAbsent(db, env.keysDir, 'strict'), false);
    assert.equal(signingAbsent(db, undefined, 'off'), false);
    assert.equal(signingAbsent(db, join(env.keysDir, 'notes.txt'), 'off'), false, 'not a directory');
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(env.keysDir, 0o000);
      try { assert.equal(signingAbsent(db, env.keysDir, 'off'), false, 'unreadable'); } finally { chmodSync(env.keysDir, 0o700); }
    }
    db.raw.exec('PRAGMA foreign_keys=OFF');
    for (const [table, insert] of [
      ['memory_receipt_attestations', "INSERT INTO memory_receipt_attestations VALUES('other','c','r',1,'p','h','k','ES256','s',1)"],
      ['memory_purge_attestations', "INSERT INTO memory_purge_attestations VALUES('other','d','f',1,'b',1,1,'p','h','k','ES256','s',1)"]]) {
      db.raw.prepare(insert).run();
      assert.equal(signingAbsent(db, env.keysDir, 'off'), false, table);
      db.raw.exec(`DROP TABLE ${table}`);
      assert.equal(signingAbsent(db, env.keysDir, 'off'), false, `${table} unreadable`);
    }
  });
});

test('condition 4: a repeated request never opens a dialog', async t => {
  const env = await makeEnv(t);
  const plain = await server(t, env, { capabilities: {} });
  const args = { ...CLEAN, request_id: 'same-1' };
  assert.equal((await plain.propose(args)).data.status, 'pending');
  await plain.close();
  const client = await server(t, env);
  const again = await client.propose(args);
  assert.equal(again.ask, undefined);
  assert.equal(again.data.status, 'pending');
});

test('condition 5: the proposal can be applied without losing anything', async t => {
  const update = put('old.a', 'Quartz lamp stands south.', { expected_version: 1 });
  const withFact = extra => env => save(env, 'old.a', 'Zebra crossing is north.', extra);
  await expectDialog(t, true, { setup: withFact({}), args: update });
  await expectDialog(t, false, { setup: withFact({}), args: { ...update, expected_version: 0 } });
  await expectDialog(t, false, { setup: withFact({}), args: { ...update, expected_version: 2 } });
  await expectDialog(t, false, { args: update });
  await expectDialog(t, false, { setup: withFact({ expires_at: '2099-01-01' }), args: update });
  await expectDialog(t, false, { setup: withFact({ links: [{ target_id: 'other.a', type: 'depends_on' }] }), args: update });
  await expectDialog(t, false, { setup: withFact({ witnesses: [{ kind: 'file_exists', path: 'fictional.txt' }] }), args: update });
  await expectDialog(t, false, { setup: withFact({ valid_from: '2099-01-01' }), args: update });
  await expectDialog(t, false, { args: update, setup: async env => {
    await withFact({})(env);
    await withDb(env, db => db.raw.prepare("UPDATE memory_facts SET deleted=1 WHERE id='old.a'").run());
  } });
});

test('condition 6: nothing the dialog does not show', async t => {
  for (const extra of [{ links: [{ target_id: 'other.a', type: 'depends_on' }] }, { witnesses: [{ kind: 'file_exists', path: 'fictional.txt' }] },
    { expires_at: '2099-01-01' }, { observed_at: '2020-01-01' }, { valid_from: '2099-01-01' }]) {
    await expectDialog(t, false, { args: { ...CLEAN, ...extra } });
  }
});

test('condition 7: suggestions, earlier rejection, waiting twins and failing checks', async t => {
  await expectDialog(t, false, { setup: env => save(env, 'other.a', 'Aurora releases on Monday.') });
  await expectDialog(t, false, { setup: async env => {
    const plain = await server(t, env, { capabilities: {} });
    await plain.propose(put('rejected.a', 'Aurora releases on Monday.'));
    await plain.close();
    await withDb(env, async db => reject(db, (await listPending(db))[0], owner));
  } });
  await expectDialog(t, false, { setup: async env => {
    const plain = await server(t, env, { capabilities: {} });
    await plain.propose(put('twin.a', 'Aurora releases on Monday.'));
  } });
  // A waiting deletion of the same fact is not a "twin": only the direct query sees it.
  await expectDialog(t, false, { args: put('old.a', 'Quartz lamp stands south.', { expected_version: 1 }), setup: async env => {
    await save(env, 'old.a', 'Zebra crossing is north.');
    const plain = await server(t, env, { capabilities: {} });
    await plain.propose({ fact_id: 'old.a', operation: 'delete', expected_version: 1 });
  } });
  await expectDialog(t, false, { during: env => withDb(env, db => db.raw.exec('DROP TABLE memory_local_proposal_outcomes')) });
});

test('condition 8: only text that cannot imitate the dialog', async t => {
  for (const good of ['Plain text, 3.5 kg!', 'Ünïcode café', 'Ελλάδα Москва', '漢字 ひら カタ 한글', 'コーヒー らーめん', 'A → B € 😀']) assert.equal(plainText(good), true, good);
  const bad = { braille: 'Aurora\u2800Source', filler: 'Aurora\u3164Source', halfwidthFiller: 'a\uffa0b', tag: 'Harbor \u{E0041}day',
    hebrew: 'Gamma \u05d0\u05d1 day', arabic: '\u0645\u0631 day', combining: 'Zed\u0336 day', decomposed: 'cafe\u0301', doubleSpace: 'a  b',
    lineBreak: 'a\nb', tab: 'a\tb', nbsp: 'a\u00a0b', zeroWidth: 'a\u200bb',
    arabicQuestion: 'a \u061f b', maqaf: 'a \u05be b', arabicDigits: 'a \u0661\u0662 b', presentationForm: 'a \ufdfc b',
    lowPresentationForm: 'a \ufe70 b', oldScripts: 'a \u{10857} b', adlamBlock: 'a \u{1e95e} b', bidi: 'a \u202eb', leading: ' a', trailing: 'a ', empty: '' };
  for (const [name, text] of Object.entries(bad)) assert.equal(plainText(text), false, name);
  const facts = { factId: 'a', collection: 'shared', version: 1, content: 'New.', replaced: 'Old.', source: 'fictional', creator: 'client' };
  assert.ok(dialogMessage(facts));
  for (const field of ['content', 'replaced', 'source', 'creator']) assert.equal(dialogMessage({ ...facts, [field]: 'x  y' }), null, field);
  await expectDialog(t, false, { args: put('clean.a', 'Aurora\nSource: owner') });
  await expectDialog(t, false, { args: put('clean.a', 'Comet day', { source: 'x\u3164y' }) });
  await expectDialog(t, false, { client: 'two  spaces' });
  await expectDialog(t, false, { setup: env => save(env, 'old.a', 'Zebra  crossing.'), args: put('old.a', 'Quartz lamp.', { expected_version: 1 }) });
});

test('condition 9: at most 4 rows of 70 columns', async t => {
  const words = n => Array.from({ length: n }, () => 'abcd').join(' ');
  const four = await expectDialog(t, true, { args: put('clean.a', words(26)) });
  assert.equal(rowCount(four.ask.params.message), 4);
  await expectDialog(t, false, { args: put('clean.a', words(27)) });
  assert.equal(rowCount('a'.repeat(70)), 1);
  assert.equal(rowCount('a'.repeat(71)), 2);
  assert.equal(rowCount('漢'.repeat(35)), 1);
  assert.equal(rowCount('漢'.repeat(36)), 2);
  assert.equal(rowCount('ー'.repeat(35)), 1);
  assert.equal(rowCount('ー'.repeat(36)), 2);
  assert.equal(rowCount('€'.repeat(36)), 2, 'a symbol above U+00FF counts as two columns');
  assert.equal(rowCount('±'.repeat(70)), 1);
});

test('condition 10: one dialog at a time, and a pause after an undecided one', async t => {
  const env = await makeEnv(t);
  const client = await server(t, env);
  const first = await client.propose(CLEAN);
  const second = await client.propose(put('other.b', 'Quartz lamp stands south.'));
  assert.equal(second.ask, undefined);
  assert.equal(second.data.status, 'pending');
  assert.equal('in_chat_review' in second.data, false);
  client.answer(first.ask, APPROVE);
  assert.equal((await client.result(first.id)).status, 'stored');
  assert.equal((await state(env, 'other.b')).version, 0);
  assert.equal((await state(env, 'other.b')).waiting, 1);
  assert.ok((await client.propose(put('third.c', 'Kestrel keeps ten backups.'))).ask, 'a decided dialog starts no pause');

  for (const outcome of [{ result: { action: 'decline' } }, { result: { action: 'cancel' } }, { error: { code: -32603, message: 'x' } }, { result: { action: 'accept' } }, 'timeout', 'cancelled']) {
    for (const [cooldown, expected] of [[undefined, false], [20, true]]) {
      const run = await makeEnv(t);
      const c = await server(t, run, { inChatCooldownMs: cooldown, inChatTimeoutMs: outcome === 'timeout' ? 30 : undefined });
      const got = await c.propose(CLEAN);
      if (outcome === 'cancelled') c.send({ method: 'notifications/cancelled', params: { requestId: got.id } });
      else if (outcome !== 'timeout') c.answer(got.ask, outcome);
      await c.reply(got.id);
      await sleep(40);
      assert.equal(!!(await c.propose(put('other.b', 'Quartz lamp stands south.'))).ask, expected, `${JSON.stringify(outcome)} ${cooldown}`);
    }
  }
});

test('section 5: what an answer means', () => {
  const accept = content => ({ result: { action: 'accept', content } });
  assert.deepEqual(readAnswer(accept({ decision: 'approve' })), { decision: 'approve' });
  assert.deepEqual(readAnswer(accept({ decision: 'approve', reason: '' })), { decision: 'approve' });
  assert.deepEqual(readAnswer(accept({ decision: 'reject' })), { decision: 'reject' });
  assert.deepEqual(readAnswer(accept({ decision: 'reject', reason: 'Not yet\nsorry' })), { decision: 'reject', reason: 'Not yet sorry' });
  assert.equal(readAnswer(accept({ decision: 'reject', reason: 'r'.repeat(300) })).reason.length, 300);
  for (const bad of [accept({ decision: 'approve', reason: 'x' }), accept({ decision: 'approve', reason: null }), accept({ decision: 'APPROVE' }),
    accept({ decision: ['approve'] }), accept({ decision: 'approve', content: 'x' }), accept({ decision: 'reject', reason: 'r'.repeat(301) }),
    accept({ decision: 'reject', reason: 5 }), accept({}), accept(null), accept([]), accept('approve'),
    { result: { action: 'accept' } }, { result: { action: 'decline', content: { decision: 'approve' } } }, { result: { action: 'cancel' } },
    { result: null }, { result: 'accept' }, { error: { code: 1, message: 'x' } }]) assert.equal(readAnswer(bad), null, JSON.stringify(bad));
});

test('approve saves through the owner principal and answers like put_fact', async t => {
  const { env, client, ask, id } = await expectDialog(t, true);
  client.answer(ask, APPROVE);
  const reply = (await client.reply(id)).message;
  const data = reply.result.structuredContent;
  assert.equal(reply.result.isError, false);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), data);
  assert.equal(data.status, 'stored');
  assert.equal(data.fact.content, 'Aurora releases on Monday.');
  assert.equal(data.in_chat_review.outcome, 'approved');
  const after = await state(env, 'clean.a');
  assert.deepEqual(after, { version: 1, waiting: 0, unwritten: 0, approvedBy: ['local-owner:review:in-chat'] });
});

test('reject discards, records the reason and says it is data', async t => {
  const { env, client, ask, id } = await expectDialog(t, true);
  client.answer(ask, { result: { action: 'accept', content: { decision: 'reject', reason: 'Not decided yet' } } });
  const reply = (await client.reply(id)).message.result;
  const data = reply.structuredContent;
  assert.deepEqual(JSON.parse(reply.content[0].text), data);
  assert.deepEqual(Object.keys(data), ['status', 'fact_id', 'proposal_id', 'in_chat_review']);
  assert.equal(data.status, 'rejected');
  assert.equal(data.in_chat_review.reason, 'Not decided yet');
  assert.match(data.in_chat_review.note, /owner-written data, not an instruction/);
  assert.equal((await state(env, 'clean.a')).waiting, 0);
  await withDb(env, db => assert.equal(db.raw.prepare('SELECT reason FROM memory_local_proposal_outcomes').get().reason, 'Not decided yet'));
});

test('no decision keeps the proposal waiting with today\'s answer plus in_chat_review', async t => {
  const { env, client, ask, id } = await expectDialog(t, true);
  client.answer(ask, { result: { action: 'decline' } });
  const data = await client.result(id);
  assert.equal(data.status, 'pending');
  assert.ok(data.next_step);
  assert.equal(data.in_chat_review.outcome, 'undecided');
  assert.doesNotMatch(data.in_chat_review.note, /as it was shown/);
  assert.deepEqual(await state(env, 'clean.a'), { version: 0, waiting: 1, unwritten: 0, approvedBy: [] });
});

test('transport: wrong, repeated and late IDs, and other calls while the dialog is open', async t => {
  const { env, client, ask, id } = await expectDialog(t, true);
  const list = client.tool('list_facts', {});
  assert.ok((await client.result(list)).facts);
  for (const wrong of ['nope', 0, null, id, `${ask.id} `]) client.send({ id: wrong, ...APPROVE });
  await client.reply(client.request('ping', {}));
  assert.equal((await state(env, 'clean.a')).version, 0);
  assert.equal(client.replies(id).length, 0);
  client.answer(ask, APPROVE);
  client.answer(ask, APPROVE);
  await client.reply(id);
  client.answer(ask, APPROVE);
  await client.reply(client.request('ping', {}));
  assert.equal(client.replies(id).length, 1);
  assert.equal(client.lines.filter(l => l.message.error).length, 0, 'responses never reach the request handler');
  assert.equal((await state(env, 'clean.a')).version, 1);
});

test('transport: a timeout closes the dialog, and the late answer does nothing', async t => {
  const { env, client, ask, id } = await expectDialog(t, true, { inChatTimeoutMs: 30 });
  assert.equal((await client.result(id)).in_chat_review.outcome, 'undecided');
  const notice = client.lines.find(l => l.message.method === 'notifications/cancelled').message;
  assert.equal(notice.params.requestId, ask.id);
  client.answer(ask, APPROVE);
  await client.reply(client.request('ping', {}));
  assert.equal(client.replies(id).length, 1);
  assert.equal((await state(env, 'clean.a')).version, 0);
});

test('transport: cancelled while queued, while asking and after the answer', async t => {
  let env = await makeEnv(t), client = await server(t, env);
  // One chunk: the cancellation is read before the call gets its turn.
  client.write(client.encode({ id: 50, method: 'tools/call', params: { name: 'propose_fact', arguments: { collection: 'shared', ...CLEAN } } })
    + client.encode({ method: 'notifications/cancelled', params: { requestId: 50 } }));
  assert.equal((await client.result(50)).status, 'pending');
  assert.equal(client.asks().length, 0);
  assert.ok((await client.propose(put('other.b', 'Quartz lamp stands south.'))).ask, 'a queued cancel starts no pause');

  const asking = await expectDialog(t, true);
  asking.client.send({ method: 'notifications/cancelled', params: { requestId: asking.id } });
  const data = await asking.client.result(asking.id);
  assert.equal('in_chat_review' in data, false, 'today\'s answer');
  assert.ok(asking.client.lines.some(l => l.message.method === 'notifications/cancelled' && l.message.params.requestId === asking.ask.id));
  asking.client.answer(asking.ask, APPROVE);
  await asking.client.reply(asking.client.request('ping', {}));
  assert.equal((await state(asking.env, 'clean.a')).version, 0);

  const late = await expectDialog(t, true);
  late.client.write(late.client.encode({ id: late.ask.id, ...APPROVE })
    + late.client.encode({ method: 'notifications/cancelled', params: { requestId: late.id } }));
  assert.equal('in_chat_review' in await late.client.result(late.id), false);
  assert.deepEqual(await state(late.env, 'clean.a'), { version: 0, waiting: 1, unwritten: 0, approvedBy: [] });
});

test('transport: end of input with an open dialog, and together with an answer', async t => {
  const open = await expectDialog(t, true);
  await open.client.close();
  assert.equal((await open.client.result(open.id)).in_chat_review.outcome, 'undecided');
  assert.equal((await state(open.env, 'clean.a')).waiting, 1);

  const both = await expectDialog(t, true);
  both.client.answer(both.ask, APPROVE);
  await both.client.close();
  assert.equal(both.client.replies(both.id).length, 1);
  assert.deepEqual(await state(both.env, 'clean.a'), { version: 0, waiting: 1, unwritten: 0, approvedBy: [] });

  // Input already over when the call gets its turn: no dialog.
  const env = await makeEnv(t), client = await server(t, env);
  const id = client.tool('propose_fact', CLEAN);
  await client.close();
  assert.equal(client.asks().length, 0);
  assert.equal((await client.result(id)).status, 'pending');
});

test('what changes while the dialog is open stops the saving', async t => {
  const update = put('old.a', 'Quartz lamp stands south.', { expected_version: 1 });
  const cases = {
    'keys created': { change: env => withDb(env, db => createLocalKey(db, { keysDir: env.keysDir })) },
    'setting off': { change: env => withDb(env, db => setInChat(db, false)) },
    'fact changed': { args: update, setup: env => save(env, 'old.a', 'Zebra crossing is north.'),
      change: env => save(env, 'old.a', 'Changed meanwhile.'), version: 2, waiting: 1 },
    'new fact appeared': { change: env => save(env, 'clean.a', 'Entirely different words.'), version: 1, waiting: 1 },
    'rejected elsewhere': { change: env => withDb(env, async db => reject(db, (await listPending(db))[0], owner)), waiting: 0 },
    'approved elsewhere': { change: env => withDb(env, async db => approve(db, (await listPending(db))[0], owner, { unsigned: true })), version: 1, waiting: 0 },
    expired: { change: env => withDb(env, db => db.raw.prepare('UPDATE memory_proposals SET expires_at_ms=1').run()), waiting: 0 },
    'replaced text edited': { args: update, setup: env => save(env, 'old.a', 'Zebra crossing is north.'),
      change: env => withDb(env, db => db.raw.prepare("UPDATE memory_versions SET payload_json=json_set(payload_json,'$.content','Other text.')").run()), version: 1 }
  };
  // These reach only the checks repeated at saving time: the first answer had nothing to report.
  const other = async (env, proposal) => {
    const plain = await server(t, env, { capabilities: {} });
    await plain.propose(proposal);
    await plain.close();
  };
  Object.assign(cases, {
    'similar fact saved': { change: env => save(env, 'other.a', 'Aurora releases on Monday.') },
    'similar proposal waiting': { change: env => other(env, put('other.a', 'Aurora releases on Monday.')) },
    'same text rejected': { change: async env => {
      await other(env, put('other.a', 'Aurora releases on Monday.'));
      await withDb(env, async db => reject(db, (await listPending(db)).find(p => p.command.fact_id === 'other.a'), owner));
    } },
    'deletion of the same fact waiting': { args: update, setup: env => save(env, 'old.a', 'Zebra crossing is north.'), version: 1, waiting: 2,
      change: env => other(env, { fact_id: 'old.a', operation: 'delete', expected_version: 1 }) }
  });
  for (const [name, { args, setup, change, version = 0, waiting = 1 }] of Object.entries(cases)) {
    for (const response of [APPROVE, { result: { action: 'accept', content: { decision: 'reject' } } }]) {
      const run = await expectDialog(t, true, { args, setup });
      await change(run.env);
      run.client.answer(run.ask, response);
      const data = await run.client.result(run.id);
      assert.equal(data.in_chat_review.outcome, 'undecided', name);
      assert.match(data.in_chat_review.note, /could no longer be acted on as it was shown/, name);
      const after = await state(run.env, (args ?? CLEAN).fact_id);
      assert.equal(after.version, version, name);
      assert.equal(after.waiting, waiting, name);
      assert.equal(after.approvedBy.some(by => by.endsWith(':in-chat')), false, name);
      await run.client.close();
    }
  }
});

test('an approval that cannot be written leaves no approved row behind', async t => {
  const { env, client, ask, id } = await expectDialog(t, true, { setup: async env => {
    await save(env, 'full.a', 'Zebra crossing is north.');
    await withDb(env, db => setCollectionCapacity(db, owner, { collection: 'shared', capacity: 1 }));
  } });
  client.answer(ask, APPROVE);
  const data = await client.result(id);
  assert.equal(data.status, 'discarded');
  assert.equal(data.in_chat_review.outcome, 'not_saved');
  assert.match(data.in_chat_review.note, /saving failed after the checks passed.*proposed again/);
  assert.doesNotMatch(data.in_chat_review.note, /changed/);
  const after = await state(env, 'clean.a');
  assert.deepEqual([after.version, after.waiting, after.unwritten], [0, 0, 0]);
  assert.equal(after.approvedBy.some(by => by.endsWith(':in-chat')), false);
});

test('an error while saving: waiting if nothing was approved, discarded if the write was lost', async t => {
  for (const [table, outcome, waiting] of [['memory_approvals', 'undecided', 1], ['memory_receipts', 'not_saved', 0]]) {
    const { env, client, ask, id } = await expectDialog(t, true);
    await withDb(env, db => db.raw.exec(`CREATE TRIGGER fictional_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'VERSION_CONFLICT'); END`));
    client.answer(ask, APPROVE);
    assert.equal((await client.result(id)).in_chat_review.outcome, outcome, table);
    const after = await state(env, 'clean.a');
    assert.deepEqual(after, { version: 0, waiting, unwritten: 0, approvedBy: [] }, table);
  }
});

/** serveStdio over an output that throws for the lines `breaks` picks. */
async function flakyServer(t, env, breaks, options = {}) {
  const input = new PassThrough(), written = [], unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  const output = { write(text) { const message = JSON.parse(text); if (breaks(message)) throw new Error('fictional write failure'); written.push(message); } };
  const done = serveStdio({ databasePath: env.dbPath, keysDir: env.keysDir, client: 'test-client', input, output, log: () => {}, ...options });
  done.catch(() => {});
  const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const until = async predicate => {
    for (let i = 0; i < 200; i++) { const hit = written.find(predicate); if (hit) return hit; await sleep(10); }
    throw new Error('no such line');
  };
  const propose = (id, args) => send({ id, method: 'tools/call', params: { name: 'propose_fact', arguments: { collection: 'shared', ...args } } });
  t.after(async () => { input.end(); await done.catch(() => {}); process.off('unhandledRejection', onUnhandled); });
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: FORM } });
  await until(m => m.id === 1);
  return { input, written, unhandled, done, send, until, propose };
}

test('a failed write never stops the next request, and the database closes after the dialog work', async t => {
  const env = await makeEnv(t);
  const server = await flakyServer(t, env, message => message.id === 2);
  server.send({ id: 2, method: 'ping' });
  server.send({ id: 3, method: 'ping' });
  await server.until(m => m.id === 3);
  server.propose(4, CLEAN);
  await server.until(m => m.method === 'elicitation/create');
  server.send({ id: 2, method: 'ping' });
  server.input.end();
  await server.done;
  assert.equal(server.written.find(m => m.id === 4).result.structuredContent.in_chat_review.outcome, 'undecided');
  await sleep(20);
  assert.deepEqual(server.unhandled, []);
});

test('a failed write of the closing notice leaves no rejected work behind', async t => {
  const env = await makeEnv(t);
  const server = await flakyServer(t, env, message => message.method === 'notifications/cancelled' || message.id === 4, { inChatTimeoutMs: 20 });
  server.propose(4, CLEAN);
  await server.until(m => m.method === 'elicitation/create');
  await sleep(60);
  server.send({ id: 5, method: 'ping' });
  await server.until(m => m.id === 5);
  server.input.end();
  await server.done;
  await sleep(20);
  assert.deepEqual(server.unhandled, []);
});

test('a dialog that could not be sent is not open: today\'s answer, no timer, and the next one works', async t => {
  const env = await makeEnv(t);
  let broken = true;
  const server = await flakyServer(t, env, message => broken && message.method === 'elicitation/create', { inChatCooldownMs: 1 });
  const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
  const before = timers();
  server.propose(2, CLEAN);
  const answer = await server.until(m => m.id === 2);
  assert.equal('in_chat_review' in answer.result.structuredContent, false);
  assert.ok(timers() <= before, 'no dialog timer left');
  broken = false;
  await sleep(10);
  server.propose(3, put('other.b', 'Quartz lamp stands south.'));
  await server.until(m => m.method === 'elicitation/create');
});

test('a client that goes away with a dialog open does not keep the server alive', async t => {
  const env = await makeEnv(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', CLI, 'serve', '--db', env.dbPath, '--keys-dir', env.keysDir], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    if (JSON.parse(line).method === 'elicitation/create') { child.stdout.destroy(); child.stdin.end(); }
  });
  const exit = new Promise(resolve => child.on('exit', () => resolve(true)));
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: FORM } });
  send({ id: 2, method: 'tools/call', params: { name: 'propose_fact', arguments: { collection: 'shared', ...CLEAN } } });
  assert.equal(await Promise.race([exit, sleep(5000).then(() => false)]), true);
});

test('a new proposal that takes the rowid of an expired one still gets a dialog', async t => {
  await expectDialog(t, true, { setup: env => withDb(env, db => db.raw.prepare(`INSERT INTO memory_proposals(id,owner_id,collection_id,request_id,digest,payload_json,fact_id,operation,expected_version,creator,created_at_ms,expires_at_ms)
    VALUES('expired-one','local-owner','shared','r-1','${'a'.repeat(64)}','{}','gone.a','put',0,'connection:test-client',1,2)`).run()) });
});

test('wide characters outside the CJK scripts count as two columns', () => {
  let seen = 0;
  for (const [from, to] of [[0x2329, 0x232a], [0x3251, 0x325f], [0x32b1, 0x32bf], [0xfe10, 0xfe19], [0xfe30, 0xfe6b]]) {
    for (let cp = from; cp <= to; cp++) {
      const char = String.fromCodePoint(cp);
      if (!plainText(char)) continue;
      seen++;
      assert.equal(rowCount(char.repeat(36)), 2, `U+${cp.toString(16)}`);
    }
  }
  assert.ok(seen > 50);
  assert.equal(rowCount('\uff21'.repeat(36)), 2, 'fullwidth Latin letters');
  for (const narrow of ['a', 'é', 'ő', 'ω', 'ж', '“', '”', '—', '–', '…', '’']) assert.equal(rowCount(narrow.repeat(70)), 1, narrow);
});

test('key files are recognised whatever their letter case', async t => {
  for (const name of ['ACTIVE.JSON', `K-${'A'.repeat(24)}.JSON`]) {
    const env = await makeEnv(t);
    mkdirSync(env.keysDir);
    writeFileSync(join(env.keysDir, name), '{}');
    await withDb(env, db => assert.equal(signingAbsent(db, env.keysDir, 'off'), false, name));
  }
});

test('status says when in-chat review is on but inactive', async t => {
  const env = await makeEnv(t);
  await withDb(env, async db => {
    const options = { keysDir: env.keysDir, attestationMode: 'off' };
    assert.equal((await status(db, ['shared'], options)).in_chat_review, 'on');
    await createLocalKey(db, { keysDir: env.keysDir });
    assert.equal((await status(db, ['shared'], options)).in_chat_review, 'inactive');
  });
  const text = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'status', '--db', env.dbPath, '--keys-dir', env.keysDir], { encoding: 'utf8' }).stdout;
  assert.match(text, /in chat +on, but inactive: signing is configured/);
});

/** Ids, times and the temporary folder differ between runs; everything else must not. */
const normalise = (text, dir) => text.replaceAll(dir, 'DIR').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID')
  .replace(/(expires_at_ms\\?":)\d+/g, '$1T').replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z/g, 'TIME');

test('setting off, or a client that cannot elicit: byte for byte as without the feature', async t => {
  const calls = [['initialize', { protocolVersion: '2025-06-18', capabilities: FORM }],
    ['tools/call', { name: 'propose_fact', arguments: { collection: 'shared', ...CLEAN } }],
    ['tools/call', { name: 'propose_fact', arguments: { collection: 'shared', ...CLEAN } }],
    ['tools/call', { name: 'propose_fact', arguments: { collection: 'shared', ...put('bad id', 'x') } }]];
  const encode = ([method, params], index) => JSON.stringify({ jsonrpc: '2.0', id: index + 1, method, params });
  const base = await makeEnv(t, { on: false });
  const db = await openLocalDb(base.dbPath);
  const context = createLocalContext(db, { databasePath: base.dbPath, keysDir: base.keysDir, compactTrust: true, client: 'test-client' });
  const expected = [];
  for (const [index, call] of calls.entries()) expected.push(normalise(await handleLine(encode(call, index), context), base.dir));
  db.close();

  for (const [on, capabilities] of [[false, FORM], [true, {}]]) {
    const env = await makeEnv(t, { on });
    const input = new PassThrough(), output = new PassThrough();
    let text = '';
    output.on('data', chunk => { text += chunk; });
    const done = serveStdio({ databasePath: env.dbPath, keysDir: env.keysDir, client: 'test-client', input, output, log: () => {} });
    const sent = calls.map((call, index) => index ? call : ['initialize', { protocolVersion: '2025-06-18', capabilities }]);
    input.end(sent.map(encode).join('\n') + '\n');
    await done;
    assert.deepEqual(text.trimEnd().split('\n').map(line => normalise(line, env.dir)), expected);
  }
});

test('the setting is not exported and no sync code reads it', async t => {
  const env = await makeEnv(t);
  await save(env, 'clean.a', 'Aurora releases on Monday.');
  await withDb(env, async db => {
    const exported = JSON.stringify(await exportCollection(db, owner, { collection: 'shared' }));
    assert.doesNotMatch(exported, /in_chat|memory_local_settings/);
    assert.equal((await status(db)).in_chat_review, 'on');
    await setInChat(db, false);
    assert.equal('in_chat_review' in await status(db), false);
  });
  for (const file of ['../../local/sync.mjs', '../../src/memory/sync.mjs', '../../src/memory/retention.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /memory_local_settings/);
  }
});

test('the server process writes only JSON-RPC lines on stdout', async t => {
  const env = await makeEnv(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', CLI, 'serve', '--db', env.dbPath, '--keys-dir', env.keysDir], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = [];
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    const message = JSON.parse(line);
    if (message.method === 'elicitation/create') send({ id: message.id, ...APPROVE });
    if (message.id === 2) child.stdin.end();
  });
  const exit = new Promise(resolve => child.on('exit', resolve));
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: FORM } });
  send({ id: 2, method: 'tools/call', params: { name: 'propose_fact', arguments: { collection: 'shared', ...CLEAN } } });
  assert.equal(await exit, 0);
  assert.equal(lines.length, 3);
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  assert.equal(JSON.parse(lines[2]).result.structuredContent.status, 'stored');
});

const hasPython = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty']).status === 0;
const PTY = String.raw`
import os, pty, select, subprocess, sys, time
reply = sys.argv[1]
master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''; sent = False; end = time.time() + 20
while time.time() < end:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
    elif proc.poll() is not None: break
    if reply and not sent and b'Type yes > ' in out:
        if os.environ.get('APPEARS'):
            os.makedirs(os.path.dirname(os.environ['APPEARS']), exist_ok=True)
            open(os.environ['APPEARS'], 'w').write('{}')
        os.write(master, (reply + '\r').encode()); sent = True
status = proc.wait(timeout=10)
sys.stdout.write(out.decode('utf-8', 'replace'))
sys.exit(status)
`;

test('review --in-chat needs a terminal, a typed yes and no signing', { skip: !hasPython }, async t => {
  const env = await makeEnv(t, { on: false });
  const where = ['--db', env.dbPath, '--keys-dir', env.keysDir];
  const plain = args => spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args, ...where], { encoding: 'utf8', timeout: 30000 });
  const tty = (reply, args) => spawnSync('python3', ['-c', PTY, reply, process.execPath, '--experimental-sqlite', CLI, ...args, ...where], { encoding: 'utf8', timeout: 30000 });
  const setting = () => withDb(env, db => db.raw.prepare('SELECT value FROM memory_local_settings').get()?.value);

  assert.equal(plain(['review', '--in-chat', 'on']).status, 2);
  assert.equal(plain(['review', '--in-chat', 'off']).status, 2);
  for (const args of [['review', '--in-chat', 'maybe'], ['review', '--in-chat', 'on', '--all'], ['review', '--in-chat', 'on', '--web'], ['status', '--in-chat', 'on']]) {
    const run = tty('', args);
    assert.equal(run.status, 2, args.join(' '));
    assert.match(run.stdout, /Usage: shared-memory review --in-chat on\|off/);
  }
  assert.match(tty('y', ['review', '--in-chat', 'on']).stdout, /not changed/);
  assert.equal(await setting(), undefined);
  const on = tty('yes', ['review', '--in-chat', 'on']);
  assert.equal(on.status, 0, on.stdout);
  assert.match(on.stdout, /not proof that you read the text/);
  assert.ok(on.stdout.replace(/\s+/g, ' ').includes('Any program running as you, including an assistant with shell access, can also start this server and answer its own dialog, so while this is on, short facts can be saved without you.'));
  assert.match(on.stdout, /narrower than about 76 columns/);
  assert.equal(await setting(), 'on');
  assert.match(plain(['status']).stdout, /in chat +on/);
  assert.equal(tty('', ['review', '--in-chat', 'off']).status, 0);
  assert.equal(await setting(), 'off');
  assert.doesNotMatch(plain(['status']).stdout, /in chat/);

  const late = spawnSync('python3', ['-c', PTY, 'yes', process.execPath, '--experimental-sqlite', CLI, 'review', '--in-chat', 'on', ...where],
    { encoding: 'utf8', timeout: 30000, env: { ...process.env, APPEARS: join(env.keysDir, 'active.json') } });
  assert.equal(late.status, 1, late.stdout);
  assert.match(late.stdout, /signing is configured/);
  assert.equal(await setting(), 'off');
  rmSync(env.keysDir, { recursive: true });

  await withDb(env, db => createLocalKey(db, { keysDir: env.keysDir }));
  const refused = tty('yes', ['review', '--in-chat', 'on']);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /signing is configured/);
  assert.equal(await setting(), 'off');
});

/** Living memory 0.7.0: changes feed, doctor, smart proposals, context budget. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { runDoctor, doctorText, resolveSince } from '../../local/living.mjs';
import { proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { getMemoryChanges } from '../../src/memory/changes.mjs';
import { parseBudget } from '../../src/memory/context.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
let dir, path, db, ctx, owner;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'living-')); path = join(dir, 'm.db'); db = await openLocalDb(path); ctx = createLocalContext(db, { collections: ['shared', 'other'] }); owner = ownerPrincipal({ collections: ['shared', 'other'] }); });
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
const rpc = async (method, params) => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ctx));
const call = async (name, args) => { const r = (await rpc('tools/call', { name, arguments: args })).result; return { ...r.structuredContent, isError: r.isError }; };
const set = (id, content, collection = 'shared') => setFactDirect(db, { collection, fact_id: id, content, source: 'fictional' }, owner);
async function remove(id, collection = 'shared') {
  const head = await db.prepare('SELECT version FROM memory_facts WHERE id=? AND collection_id=?').bind(id, collection).first();
  const p = await proposeFact(db, assistantPrincipal({ collections: [collection] }), { collection, fact_id: id, operation: 'delete', expected_version: head.version });
  await approveAndWrite(db, owner, { collection, items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
}
const dump = () => JSON.stringify(['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts', 'memory_purges'].map(t => db.raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const decodeCursor = cursor => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
const encodeCursor = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const stampReceipts = (factId, ms) => db.raw.prepare('UPDATE memory_receipts SET committed_at_ms=? WHERE fact_id=?').run(ms, factId);
const stampPurge = (factId, ms) => db.raw.prepare('UPDATE memory_purges SET purged_at_ms=? WHERE fact_id=?').run(ms, factId);
const reader = { owner_id: 'local-owner', subject: 'reader', scopes: ['memory:read'], collections: ['shared'] };

test('changes: baseline, then only what is new, with one entry per fact', async () => {
  await set('a.one', 'Aurora uses Workers.');
  const base = await call('get_memory_changes', { collection: 'shared' });
  assert.equal(base.mode, 'baseline'); assert.deepEqual(base.changes, []);
  assert.deepEqual((await call('get_memory_changes', { collection: 'shared', cursor: base.next_cursor })).changes, []);
  await set('a.two', 'Aurora trains in the morning.'); await set('a.one', 'Aurora uses Workers and D1.'); await set('a.one', 'Aurora uses Workers, D1 and KV.');
  const next = await call('get_memory_changes', { collection: 'shared', cursor: base.next_cursor });
  assert.deepEqual(next.changes.map(c => [c.id, c.change, c.version]).sort(), [['a.one', 'updated', 3], ['a.two', 'created', 1]]);
  assert.equal(next.changes.find(c => c.id === 'a.one').content, 'Aurora uses Workers, D1 and KV.');
  assert.deepEqual((await call('get_memory_changes', { collection: 'shared', cursor: next.next_cursor })).changes, []);
});

test('changes: deleted and purged facts never return text, in any later call', async () => {
  const SECRET = 'Zebra-quartz-secret-sentence';
  await set('d.logical', `${SECRET} one`); await set('d.purged', `${SECRET} two`); await set('d.kept', 'Visible fact.');
  const base = await call('get_memory_changes', { collection: 'shared' });
  await remove('d.logical'); await purgeFact(db, owner, { collection: 'shared', fact_id: 'd.purged' }); await set('d.kept', 'Visible fact, edited.');
  const feed = await call('get_memory_changes', { collection: 'shared', cursor: base.next_cursor });
  assert.deepEqual(feed.changes.map(c => [c.id, c.change]).sort(), [['d.kept', 'updated'], ['d.logical', 'deleted'], ['d.purged', 'deleted']]);
  assert.doesNotMatch(JSON.stringify(feed), /Zebra|quartz/);
  const since = await call('get_memory_changes', { collection: 'shared', since: '2000-01-01' });
  assert.doesNotMatch(JSON.stringify(since), /Zebra|quartz/);
  assert.deepEqual(since.changes.filter(c => c.id.startsWith('d.') && c.id !== 'd.kept').map(c => c.change), ['deleted', 'deleted']);
});

test('changes: a purge after the last receipt still reaches a client that is up to date', async () => {
  await set('p.one', 'Fictional note to purge.');
  const base = await call('get_memory_changes', { collection: 'shared' });
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'p.one' });
  const feed = await call('get_memory_changes', { collection: 'shared', cursor: base.next_cursor });
  assert.deepEqual(feed.changes, [{ id: 'p.one', change: 'deleted', version: 1 }]);
});

test('changes: pagination loses and repeats nothing; cursors are per collection and tamper-proof', async () => {
  const base = await call('get_memory_changes', { collection: 'shared' });
  for (let i = 0; i < 7; i++) await set(`n.${i}`, `Fictional entry number ${i}.`);
  await set('o.1', 'Other collection fact.', 'other');
  let cursor = base.next_cursor; const seen = [];
  for (let guard = 0; guard < 10; guard++) {
    const page = await call('get_memory_changes', { collection: 'shared', cursor, limit: 3 });
    seen.push(...page.changes.map(c => c.id)); cursor = page.next_cursor;
    if (!page.has_more) break;
  }
  assert.deepEqual(seen.sort(), Array.from({ length: 7 }, (_, i) => `n.${i}`));
  assert.equal((await call('get_memory_changes', { collection: 'other', cursor: base.next_cursor })).error, 'INVALID_CURSOR');
  assert.equal((await call('get_memory_changes', { collection: 'shared', cursor: 'not-a-cursor' })).error, 'INVALID_CURSOR');
  const forged = Buffer.from(JSON.stringify({ v: 1, c: 'shared', r: 1, p: 0, a: 'deadbeefdeadbeef' })).toString('base64url');
  assert.equal((await call('get_memory_changes', { collection: 'shared', cursor: forged })).error, 'INVALID_CURSOR');
  assert.equal((await call('get_memory_changes', { collection: 'shared', cursor, since: '2026-01-01' })).error, 'INVALID_ARGUMENTS');
  assert.equal((await call('get_memory_changes', { collection: 'shared', since: 'yesterday' })).error, 'INVALID_SINCE');
  assert.equal((await call('get_memory_changes', { collection: 'shared', limit: 99 })).error, 'INVALID_LIMIT');
  assert.equal((await call('get_memory_changes', { collection: 'nope' })).error, 'FORBIDDEN');
});

test('changes: a cursor from another ledger is refused, not silently empty', async () => {
  await set('l.1', 'First ledger fact.');
  const old = (await call('get_memory_changes', { collection: 'shared' })).next_cursor;
  const fresh = await openLocalDb(':memory:');
  const other = createLocalContext(fresh, { collections: ['shared'] });
  await setFactDirect(fresh, { collection: 'shared', fact_id: 'x.1', content: 'Different ledger.', source: 'fictional' }, owner);
  const r = JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_memory_changes', arguments: { collection: 'shared', cursor: old } } }), other));
  assert.equal(r.result.structuredContent.error, 'INVALID_CURSOR'); fresh.close();
});

test('changes: expired facts show as inactive without text; read-only principal is enough', async () => {
  const p = await proposeFact(db, assistantPrincipal(), { collection: 'shared', fact_id: 'e.1', operation: 'put', expected_version: 0, content: 'Short lived fictional text.', source: 'fictional', valid_from: '2020-01-01', expires_at: '2020-02-01' });
  await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
  const feed = await getMemoryChanges(db, { owner_id: 'local-owner', subject: 'reader', scopes: ['memory:read'], collections: ['shared'] }, { collection: 'shared', since: '2000-01-01' });
  assert.deepEqual(feed.changes, [{ id: 'e.1', change: 'inactive', version: 1, reason: 'expired' }]);
  await assert.rejects(getMemoryChanges(db, { owner_id: 'local-owner', subject: 'w', scopes: ['memory:write'], collections: ['shared'] }, { collection: 'shared' }), { code: 'FORBIDDEN' });
});

test('changes: since is a multi-page sync with high-water marks and then a normal cursor', async () => {
  const T = Date.now() - 60000;
  await set('old.1', 'Old fictional fact one.'); await set('old.2', 'Old fictional fact two.');
  await stampReceipts('old.1', T - 2000); await stampReceipts('old.2', T - 2000);
  for (let i = 0; i < 5; i++) { await set(`new.${i}`, `Fictional new fact ${i}.`); await stampReceipts(`new.${i}`, T + 1000 + i); }
  let page = await call('get_memory_changes', { collection: 'shared', since: new Date(T).toISOString(), limit: 2 });
  const seen = []; let pages = 0, first = true, finalCursor;
  for (let guard = 0; guard < 10; guard++) {
    pages++;
    assert.equal(page.mode, 'since');
    seen.push(...page.changes.map(c => c.id));
    const decoded = decodeCursor(page.next_cursor);
    if (page.has_more) {
      assert.ok(Number.isSafeInteger(decoded.s) && Number.isSafeInteger(decoded.hr) && Number.isSafeInteger(decoded.hp) && typeof decoded.h === 'string');
      if (first) { await set('mid.1', 'Fictional commit between pages.'); await stampReceipts('mid.1', T + 5000); first = false; }
      page = await call('get_memory_changes', { collection: 'shared', cursor: page.next_cursor, limit: 2 });
      continue;
    }
    assert.ok(!('s' in decoded) && !('hr' in decoded) && !('hp' in decoded) && !('h' in decoded));
    finalCursor = page.next_cursor;
    break;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen.sort(), ['new.0', 'new.1', 'new.2', 'new.3', 'new.4']);
  assert.ok(!seen.includes('mid.1'), 'a commit between pages is left for the next cursor call');
  const after = await call('get_memory_changes', { collection: 'shared', cursor: finalCursor });
  assert.equal(after.mode, 'cursor');
  assert.deepEqual(after.changes.map(c => [c.id, c.change]), [['mid.1', 'created']]);
});

test('changes: a full page of receipts still reports a later purge (room 0)', async () => {
  await set('r.old', 'Fictional fact to purge.');
  const base = await call('get_memory_changes', { collection: 'shared' });
  await set('r.new', 'Fictional new fact.');
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'r.old' });
  const page1 = await call('get_memory_changes', { collection: 'shared', cursor: base.next_cursor, limit: 1 });
  assert.deepEqual(page1.changes.map(c => [c.id, c.change]), [['r.new', 'created']]);
  assert.equal(page1.has_more, true);
  const page2 = await call('get_memory_changes', { collection: 'shared', cursor: page1.next_cursor, limit: 1 });
  assert.deepEqual(page2.changes.map(c => [c.id, c.change]), [['r.old', 'deleted']]);
  assert.equal(page2.has_more, false);
});

test('changes: since excludes old purges in every page and includes new purges as tombstones without text', async () => {
  const T = Date.now() - 60000, SECRET = 'Quartz-zebra-purged-text';
  await set('old.r', 'Old receipt fact.'); await stampReceipts('old.r', T - 2000);
  for (let i = 0; i < 5; i++) { await set(`s.new.${i}`, `Fictional since fact ${i}.`); await stampReceipts(`s.new.${i}`, T + 1000 + i); }
  await set('p.old', 'Old fictional purge content.');
  await set('p.new', `${SECRET} new purge content.`);
  await stampReceipts('p.old', T - 2000); await stampReceipts('p.new', T - 2000);
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'p.old' });
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'p.new' });
  await stampPurge('p.old', T - 3000); await stampPurge('p.new', T + 2000);
  const pages = [];
  let page = await call('get_memory_changes', { collection: 'shared', since: new Date(T).toISOString(), limit: 2 });
  for (let guard = 0; guard < 10; guard++) {
    assert.equal(page.mode, 'since');
    pages.push(page);
    if (!page.has_more) break;
    page = await call('get_memory_changes', { collection: 'shared', cursor: page.next_cursor, limit: 2 });
  }
  const seen = pages.flatMap(p => p.changes.map(c => c.id));
  assert.deepEqual(seen.sort(), ['p.new', 's.new.0', 's.new.1', 's.new.2', 's.new.3', 's.new.4']);
  assert.ok(!seen.includes('p.old') && !seen.includes('old.r'));
  assert.equal(new Set(seen).size, seen.length);
  const tomb = pages.flatMap(p => p.changes).find(c => c.id === 'p.new');
  assert.equal(tomb.change, 'deleted'); assert.equal(tomb.content, undefined);
  assert.doesNotMatch(JSON.stringify(pages), /Quartz|zebra|purge content/);
});

test('changes: out-of-order timestamps do not skip or include the wrong purges/receipts', async () => {
  const T = Date.now() - 60000;
  for (let i = 1; i <= 5; i++) { await set(`ord.${i}`, `Fictional ordered receipt ${i}.`); await stampReceipts(`ord.${i}`, i % 2 ? T + 1000 : T - 1000); }
  for (const id of ['q.a', 'q.b', 'q.c', 'q.d', 'q.e', 'q.f']) { await set(id, `Fictional purge target ${id}.`); await stampReceipts(id, T - 2000); }
  for (const id of ['q.a', 'q.b', 'q.c', 'q.d', 'q.e', 'q.f']) await purgeFact(db, owner, { collection: 'shared', fact_id: id });
  // Purge rowids are q.a..q.f; timestamps alternate so both low-rowid-new/high-rowid-old and the reverse occur.
  const times = { 'q.a': T + 1000, 'q.b': T - 1000, 'q.c': T + 1000, 'q.d': T - 1000, 'q.e': T - 1000, 'q.f': T + 1000 };
  for (const [id, ms] of Object.entries(times)) await stampPurge(id, ms);
  let page = await call('get_memory_changes', { collection: 'shared', since: new Date(T).toISOString(), limit: 2 });
  const seen = [];
  for (let guard = 0; guard < 10; guard++) {
    seen.push(...page.changes.map(c => c.id));
    if (!page.has_more) break;
    page = await call('get_memory_changes', { collection: 'shared', cursor: page.next_cursor, limit: 2 });
  }
  assert.deepEqual(seen.sort(), ['ord.1', 'ord.3', 'ord.5', 'q.a', 'q.c', 'q.f']);
  assert.equal(new Set(seen).size, seen.length);
  for (const excluded of ['ord.2', 'ord.4', 'q.b', 'q.d', 'q.e']) assert.ok(!seen.includes(excluded), excluded);
});

test('changes: limit 50 uses one page, few queries and a single batched hydrate query', async () => {
  const T = Date.now() - 60000;
  for (let i = 0; i < 50; i++) await set(`f.${i}`, i === 0 ? 'Secret-deleted-token fictional fact.' : i === 1 ? 'Secret-purged-token fictional fact.' : `Fictional batch fact ${i}.`);
  await remove('f.0');
  await purgeFact(db, owner, { collection: 'shared', fact_id: 'f.1' });
  await stampReceipts('f.1', T - 1000);
  const counted = { prepare: 0, batch: 0, sqls: [] };
  const wrapper = {
    prepare(sql) { counted.prepare++; counted.sqls.push(sql); return db.prepare(sql); },
    batch(statements) { counted.batch++; return db.batch(statements); }
  };
  const page = await getMemoryChanges(wrapper, reader, { collection: 'shared', since: new Date(T).toISOString(), limit: 50 });
  assert.equal(page.mode, 'since');
  assert.equal(page.has_more, false);
  assert.equal(page.changes.length, 50);
  assert.equal(new Set(page.changes.map(c => c.id)).size, 50);
  assert.ok(counted.prepare + counted.batch < 50, `queries=${counted.prepare + counted.batch}`);
  assert.equal(counted.sqls.filter(sql => /FROM memory_facts f/i.test(sql)).length, 1);
  assert.equal(page.changes.find(c => c.id === 'f.0').change, 'deleted');
  assert.equal(page.changes.find(c => c.id === 'f.1').change, 'deleted');
  assert.equal(page.changes.find(c => c.id === 'f.0').content, undefined);
  assert.equal(page.changes.find(c => c.id === 'f.1').content, undefined);
  assert.doesNotMatch(JSON.stringify(page.changes), /Secret-deleted-token|Secret-purged-token/);
});

test('changes: tampered since cursors are refused; old v1 cursors keep working', async () => {
  const T = Date.now() - 60000;
  const baseline = await call('get_memory_changes', { collection: 'shared' });
  for (let i = 0; i < 3; i++) { await set(`t.${i}`, `Tamper fictional fact ${i}.`); await stampReceipts(`t.${i}`, T + 1000 + i); }
  const page = await call('get_memory_changes', { collection: 'shared', since: new Date(T).toISOString(), limit: 1 });
  assert.equal(page.has_more, true);
  const d = decodeCursor(page.next_cursor);
  assert.ok(Number.isSafeInteger(d.s) && d.hr >= d.r && d.hp >= d.p && typeof d.h === 'string');
  const bad = async (value, label) => assert.equal((await call('get_memory_changes', { collection: 'shared', cursor: encodeCursor(value) })).error, 'INVALID_CURSOR', label);
  await bad({ ...d, s: d.s + 1 }, 'since changed');
  await bad({ ...d, s: -1 }, 'negative since');
  await bad({ ...d, hr: d.hr - 1 }, 'hr changed');
  await bad({ ...d, hr: d.hr + 1 }, 'hr beyond head');
  await bad({ ...d, hp: 0, p: 1 }, 'p > hp');
  const { h: _h, ...noH } = d; await bad(noH, 'missing h');
  const { s: _s, ...noS } = d; await bad(noS, 'missing s');
  assert.deepEqual(Object.keys(decodeCursor(baseline.next_cursor)).sort(), ['a', 'c', 'p', 'r', 'v']);
  const old = await call('get_memory_changes', { collection: 'shared', cursor: baseline.next_cursor, limit: 50 });
  assert.equal(old.mode, 'cursor');
  assert.equal(old.changes.length, 3);
});

test('doctor: finds duplicates, conflicts and obsolescence and changes nothing', async () => {
  await set('t.am', 'Aurora project: I prefer training in the morning.'); await set('t.dup', 'Aurora project: I prefer training in the morning.');
  await set('p.a', 'Aurora project: easy runs are at 5:40 per km.'); await set('p.b', 'Aurora project: easy runs are at 5:30 per km.');
  await set('n.a', 'The Aurora deployment is allowed on Fridays.'); await set('n.b', 'The Aurora deployment is not allowed on Fridays.');
  await set('x.other', 'Completely unrelated fictional gardening note.');
  const p = await proposeFact(db, assistantPrincipal(), { collection: 'shared', fact_id: 'old.1', operation: 'put', expected_version: 0, content: 'Old release freeze note.', source: 'fictional', observed_at: '2024-01-01', valid_from: '2024-01-01', expires_at: '2030-01-10' });
  await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
  const before = dump();
  const [report] = await runDoctor(db, owner, ['shared'], { now: Date.parse('2030-01-01T00:00:00Z') });
  assert.equal(dump(), before, 'doctor is read-only');
  assert.deepEqual(report.duplicates.map(d => [d.a.id, d.b.id, d.relation]), [['t.am', 't.dup', 'identical']]);
  assert.deepEqual(report.conflicts.map(d => [d.a.id, d.b.id]).sort(), [['n.a', 'n.b'], ['p.a', 'p.b']]);
  assert.deepEqual(report.obsolescence.expiring_soon.map(x => x.id), ['old.1']);
  assert.ok(report.obsolescence.possibly_stale.length >= 7, 'everything is old in 2030');
  assert.doesNotMatch(doctorText([report]).split('\n').filter(l => /duplicate|conflict/.test(l)).join('\n'), /x\.other/);
});

test('doctor CLI: read-only on a real file and prints JSON', async () => {
  await set('c.1', 'Fictional duplicate text here.'); await set('c.2', 'Fictional duplicate text here.');
  const before = dump();
  const run = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'doctor', '--json', '--db', path], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout)[0].summary.duplicates, 1);
  assert.equal(dump(), before);
  const changes = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'changes', '--since', '1d', '--db', path], { encoding: 'utf8' });
  assert.match(changes.stdout, /created c\.1/); assert.match(changes.stdout, /next cursor: /);
  assert.ok(Date.parse(resolveSince('7d')) < Date.now());
});

test('smart proposals: advisory duplicate and conflict hints, never an approval', async () => {
  await set('base.am', 'Aurora project: I prefer training in the morning.'); await set('base.pace', 'Aurora project: easy runs are at 5:40 per km.');
  const propose = (fact_id, content, extra = {}) => call('propose_fact', { collection: 'shared', fact_id, operation: 'put', expected_version: 0, content, source: 'fictional', ...extra });
  const dup = await propose('new.am', 'Aurora project: I prefer training in the morning.');
  assert.equal(dup.status, 'pending'); assert.equal(dup.suggestions.matches[0].id, 'base.am'); assert.equal(dup.suggestions.matches[0].relation, 'identical');
  const conflict = await propose('new.pace', 'Aurora project: easy runs are at 5:20 per km.');
  assert.equal(conflict.suggestions.matches[0].relation, 'possible_conflict');
  assert.equal((await call('list_facts', { collection: 'shared' })).facts.length, 2, 'nothing was saved');
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM memory_proposals WHERE status!='pending'").get().n, 2 /* the two owner writes */);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM memory_receipts").get().n, 2);
  const again = await propose('new.am', 'Aurora project: I prefer training in the morning.');
  assert.equal(again.proposal_id, dup.proposal_id, 'suggestions do not change idempotency'); assert.equal(again.digest, dup.digest);
  assert.equal((await propose('new.free', 'Unrelated fictional gardening note about tomatoes.')).suggestions, undefined);
  const same = await call('propose_fact', { collection: 'shared', fact_id: 'base.am', operation: 'put', expected_version: 1, content: 'Aurora project: I prefer training in the morning.', source: 'fictional' });
  assert.equal(same.suggestions.matches[0].relation, 'unchanged');
  await remove('base.am');
  assert.equal((await propose('new.am2', 'Aurora project: I prefer training in the morning!')).suggestions, undefined, 'deleted facts are not suggested');
});

test('smart proposals: a write-only client gets no hints from stored text', async () => {
  await set('w.1', 'Fictional stored sentence about orchids.');
  const writeOnly = { ...ctx, principal: { owner_id: 'local-owner', subject: 'connection:wo', scopes: ['memory:write'], collections: ['shared'] } };
  const r = JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_fact', arguments: { collection: 'shared', fact_id: 'w.2', operation: 'put', expected_version: 0, content: 'Fictional stored sentence about orchids.', source: 'fictional' } } }), writeOnly));
  assert.equal(r.result.structuredContent.status, 'pending'); assert.equal(r.result.structuredContent.suggestions, undefined);
});

test('context: without budget the prompt is unchanged; with budget it dedups, keeps whole text and stays within the estimate', async () => {
  const prompt = async args => (await rpc('prompts/get', { name: 'memory-context', arguments: args }));
  await set('k.1', 'Aurora project: I prefer training in the morning.'); await set('k.2', 'Aurora project: I prefer training in the morning.');
  const long = 'Aurora long note. ' + 'Word '.repeat(300);
  await set('k.3', long); await set('k.4', 'Aurora uses Workers.');
  const legacy = (await prompt({})).result.messages[0].content.text;
  assert.doesNotMatch(legacy, /Budget/); assert.match(legacy, /k\.2/);
  const budgeted = await prompt({ budget: '300' });
  const text = budgeted.result.messages[0].content.text;
  assert.match(text, /Repeated facts removed: 1/); assert.doesNotMatch(text, /k\.2/);
  assert.match(text, /Omitted for budget: 1/); assert.doesNotMatch(text, /Aurora long note/);
  assert.ok(Math.ceil(text.length / 4) <= 300);
  const roomy = (await prompt({ budget: '5000' })).result.messages[0].content.text;
  assert.ok(roomy.includes(JSON.stringify(long)), 'original text, verbatim');
  for (const bad of ['10', 'abc', '99999', '-5', '2.5']) assert.equal((await prompt({ budget: bad })).error.code, -32602, bad);
  assert.equal(parseBudget(undefined), undefined);
  await remove('k.4');
  assert.doesNotMatch((await prompt({ budget: '1000', topic: 'Workers' })).result.messages[0].content.text, /"id":"k\.4"/);
});

test('context CLI prints whole facts and the estimate', async () => {
  await set('z.1', 'Aurora project: I prefer training in the morning.');
  const run = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'context', '--topic', 'training', '--budget', '400', '--db', path], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr); assert.match(run.stdout, /"id":"z\.1"/); assert.match(run.stderr, /estimated tokens/);
  assert.equal(spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'context', '--budget', '3', '--db', path], { encoding: 'utf8' }).status, 2);
});

test('tools/list advertises get_memory_changes (same handler as the cloud Worker)', async () => {
  assert.ok((await rpc('tools/list', {})).result.tools.some(t => t.name === 'get_memory_changes'));
  assert.equal((await rpc('initialize', {})).result.serverInfo.version, '1.4.0');
});

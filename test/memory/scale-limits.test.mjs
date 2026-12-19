/** M13: bounded work per request at 10k scale (relation candidates, as-of SQL limit, overview verification). Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { LocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { findRelations, relate, features, RELATION_LIMITS } from '../../src/memory/living.mjs';
import { diagnoseCollection } from '../../src/memory/living.mjs';
import { runDoctor, doctorText } from '../../local/living.mjs';
import { listFactsAsOf } from '../../src/memory/bitemporal.mjs';
import { normalizeCommand } from '../../src/memory/ledger.mjs';
import { overviewModel, OVERVIEW_VERIFY_HISTORY_LIMIT } from '../../local/studio/read-model.mjs';
import { studio } from './studio-testkit.mjs';
import { createLocalKey, verifyLocalDatabase } from '../../local/keys.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import * as overviewPage from '../../local/studio/pages/overview.mjs';
import * as healthPage from '../../local/studio/pages/health.mjs';

let db;
beforeEach(async () => { db = await new LocalDb(':memory:').init(); });
afterEach(() => db.close());

test('M13: findRelations stays bounded on 10,000 mostly-unrelated facts and still reports duplicates/conflicts', () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    id: `scale.${String(i).padStart(5, '0')}`, version: 1, recorded_at_ms: 1,
    payload: { content: `isolated${i} token${i} marker${i}` }
  }));
  rows.push({ id: 'scale.dup.a', version: 1, recorded_at_ms: 1, payload: { content: 'fictional aurora stack canonical' } });
  rows.push({ id: 'scale.dup.b', version: 1, recorded_at_ms: 1, payload: { content: 'fictional aurora stack canonical' } });
  rows.push({ id: 'scale.conflict.a', version: 1, recorded_at_ms: 1, payload: { content: 'fictional project deadline is 09:00' } });
  rows.push({ id: 'scale.conflict.b', version: 1, recorded_at_ms: 1, payload: { content: 'fictional project deadline is 18:00' } });
  const started = performance.now();
  const result = findRelations(rows);
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 5000, `findRelations took ${elapsedMs.toFixed(1)} ms`);
  assert.deepEqual(result.duplicates.map(x => [x.a.id, x.b.id, x.relation]), [['scale.dup.a', 'scale.dup.b', 'identical']]);
  assert.deepEqual(result.conflicts.map(x => [x.a.id, x.b.id, x.relation]), [['scale.conflict.a', 'scale.conflict.b', 'possible_conflict']]);
  assert.equal(result.partial, undefined);
});

function bruteRelations(rows) {
  const parsed = rows.map(row => ({ row, f: features(row.payload_json ? JSON.parse(row.payload_json).content : row.payload.content) }));
  const duplicates = [], conflicts = [];
  for (let i = 0; i < parsed.length; i++) for (let j = i + 1; j < parsed.length; j++) {
    const found = relate(parsed[i].f, parsed[j].f);
    if (!found) continue;
    const item = { a: { id: parsed[i].row.id, version: parsed[i].row.version }, b: { id: parsed[j].row.id, version: parsed[j].row.version }, relation: found.relation, similarity: found.similarity, reasons: found.reasons };
    (found.relation === 'possible_conflict' ? conflicts : duplicates).push(item);
  }
  const order = (x, y) => y.similarity - x.similarity || x.a.id.localeCompare(y.a.id) || x.b.id.localeCompare(y.b.id);
  return { duplicates: duplicates.sort(order), conflicts: conflicts.sort(order) };
}

test('findRelations preserves exact semantics on small/medium dense sets against brute force', () => {
  let seed = 123456789;
  const rand = n => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const vocab = ['aurora', 'stack', 'project', 'deadline', 'morning', 'evening', 'alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma'];
  const rows = Array.from({ length: 50 }, (_, i) => {
    const words = Array.from({ length: 3 + rand(3) }, () => vocab[rand(vocab.length)]);
    const content = `${words.join(' ')} ${rand(3) === 0 ? '09:00' : '18:00'}${rand(4) === 0 ? ' not' : ''}`;
    return { id: `small.${String(i).padStart(3, '0')}`, version: 1, payload: { content } };
  });
  const actual = findRelations(rows);
  assert.equal(actual.partial, undefined);
  assert.deepEqual(actual, bruteRelations(rows));
});

test('findRelations dense common-term and identical 10k sets stay bounded and mark partial results clearly', () => {
  const dense = Array.from({ length: 10000 }, (_, i) => ({
    id: `dense.${i}`, version: 1, payload: { content: `common isolated${i} token${i} marker${i}` }
  }));
  const started = performance.now();
  const denseResult = findRelations(dense);
  assert.deepEqual(denseResult, { duplicates: [], conflicts: [] });
  assert.equal(denseResult.partial, undefined);
  assert.ok(performance.now() - started < 5000);

  const identical = Array.from({ length: 10000 }, (_, i) => ({
    id: `same.${String(i).padStart(5, '0')}`, version: 1, payload: { content: 'identical fictional text for bounded relations' }
  }));
  const identicalResult = findRelations(identical);
  assert.equal(identicalResult.partial, true);
  assert.equal(identicalResult.reason, 'RELATION_RESULT_LIMIT');
  assert.equal(identicalResult.duplicates.length, RELATION_LIMITS.maxResults);
  assert.ok(identicalResult.compared_pairs <= RELATION_LIMITS.maxComparedPairs);
  assert.equal(identicalResult.limits.max_results, RELATION_LIMITS.maxResults);

  // Two shared terms across 10k facts with no relation hits: pair budget stops work without OOM.
  const alpha = i => { let n = i + 1, s = ''; while (n > 0) { s += String.fromCharCode(97 + ((n - 1) % 26)); n = Math.floor((n - 1) / 26); } return s; };
  const twoShared = Array.from({ length: 10000 }, (_, i) => ({
    id: `pairs.${String(i).padStart(5, '0')}`, version: 1, payload: { content: `common second uniq${alpha(i)}` }
  }));
  const pairResult = findRelations(twoShared);
  assert.equal(pairResult.partial, true);
  assert.equal(pairResult.reason, 'RELATION_PAIR_LIMIT');
  assert.deepEqual(pairResult.duplicates, []);
  assert.deepEqual(pairResult.conflicts, []);
  assert.equal(pairResult.compared_pairs, RELATION_LIMITS.maxComparedPairs);
});

test('findRelations dense cases complete under --max-old-space-size=256 without OOM', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const script = `
    import { pathToFileURL } from 'node:url';
    const { findRelations } = await import(pathToFileURL(${JSON.stringify(join(root, 'src/memory/living.mjs'))}).href);
    const dense = Array.from({ length: 10000 }, (_, i) => ({ id: 'd.' + i, version: 1, payload: { content: 'common isolated' + i + ' token' + i + ' marker' + i } }));
    const a = findRelations(dense);
    const identical = Array.from({ length: 10000 }, (_, i) => ({ id: 's.' + String(i).padStart(5, '0'), version: 1, payload: { content: 'identical dense content for the memory limit regression' } }));
    const b = findRelations(identical);
    console.log(JSON.stringify({ dense: a, partial: b.partial, reason: b.reason, count: b.duplicates.length }));
  `;
  const result = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', script], {
    cwd: root, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(parsed.dense, { duplicates: [], conflicts: [] });
  assert.equal(parsed.partial, true);
  assert.equal(parsed.reason, 'RELATION_RESULT_LIMIT');
  assert.equal(parsed.count, RELATION_LIMITS.maxResults);
});

test('partial relation analysis is surfaced by Doctor and Studio Overview/Health without false all-clear', async () => {
  const owner = ownerPrincipal({ collections: ['shared'] });
  await setFactDirect(db, { collection: 'shared', fact_id: 'partial.a', content: 'identical fictional partial relation text.' }, owner);
  await setFactDirect(db, { collection: 'shared', fact_id: 'partial.b', content: 'identical fictional partial relation text.' }, owner);
  await setFactDirect(db, { collection: 'shared', fact_id: 'partial.c', content: 'identical fictional partial relation text.' }, owner);

  const [direct] = [diagnoseCollection('shared', await (await import('../../src/memory/ledger.mjs')).currentRows(db, 'local-owner', 'shared'), { relationLimits: { maxResults: 1 } })];
  assert.equal(direct.partial, true);
  assert.equal(direct.reason, 'RELATION_RESULT_LIMIT');
  assert.equal(direct.summary.relations_incomplete, 1);
  assert.equal(direct.summary.duplicates, 1);

  const reports = await runDoctor(db, owner, ['shared'], { relationLimits: { maxResults: 1 } });
  assert.equal(reports[0].partial, true);
  assert.equal(reports[0].summary.relations_incomplete, 1);
  const text = doctorText(reports);
  assert.match(text, /\[relations incomplete\]/);
  assert.match(text, /partial relation analysis \(RELATION_RESULT_LIMIT\)/);
  assert.match(text, /incomplete, not proof of absence/);
  assert.doesNotMatch(text, /no findings/);

  const model = await overviewModel(db, owner, { relationLimits: { maxResults: 1 } });
  assert.equal(model.healthPartial, true);
  assert.equal(model.healthSummary.relations_incomplete, 1);
  assert.equal(model.healthSummary.duplicates, 1);
  assert.ok(model.healthSummary.findings >= 2);

  // Render Studio Overview and Health with a genuinely partial collection (1001 identical facts hit the result cap).
  const t = await studio({ pages: [overviewPage, healthPage] });
  try {
    const insertV = t.db.raw.prepare('INSERT INTO memory_versions(owner_id,collection_id,fact_id,version,operation,payload_json,actor,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?)');
    const insertF = t.db.raw.prepare('INSERT INTO memory_facts(owner_id,collection_id,id,version,deleted,indexed_version,indexed_fingerprint,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)');
    t.db.raw.exec('BEGIN');
    for (let i = 0; i < 1001; i++) {
      const id = `studio.partial.${String(i).padStart(4, '0')}`;
      const payload = JSON.stringify({ collection: 'shared', request_id: `r-${i}`, fact_id: id, operation: 'put', expected_version: 0, content: 'identical weekly review text for partial analysis', source: 'fixture', observed_at: '2020-01-01T00:00:00.000Z', valid_from: '2020-01-01T00:00:00.000Z', expires_at: null });
      insertV.run('local-owner', 'shared', id, 1, 'put', payload, 'actor', 1);
      insertF.run('local-owner', 'shared', id, 1, 0, 0, null, 1);
    }
    t.db.raw.exec('COMMIT');
    const overviewHtml = await (await t.get('/')).text();
    assert.match(overviewHtml, /Partial relation analysis\./);
    assert.match(overviewHtml, /relation analysis incomplete in 1 collection/);
    assert.doesNotMatch(overviewHtml, /No findings with the default settings/);
    const healthHtml = await (await t.get('/health')).text();
    assert.match(healthHtml, /Partial relation analysis\./);
    assert.match(healthHtml, /RELATION_RESULT_LIMIT/);
    assert.match(healthHtml, /incomplete; empty or short lists do not prove absence/);
    assert.match(healthHtml, /1001 fact\(s\) checked/);
  } finally { await t.cleanup(); }
});

test('M13: listFactsAsOf applies validity/deletion/LIMIT in SQL instead of materializing every matching version', async () => {
  for (let i = 0; i < 40; i++) {
    const id = `asof.${String(i).padStart(2, '0')}`;
    const payload = JSON.stringify(normalizeCommand({
      collection: 'shared', request_id: `asof-req-${i}`, fact_id: id, operation: 'put', expected_version: 0,
      content: `fictional as-of fact ${i}`, source: 'fictional scale test', observed_at: '2020-01-01', valid_from: '2020-01-01'
    }));
    db.raw.prepare('INSERT INTO memory_versions(owner_id,collection_id,fact_id,version,operation,payload_json,actor,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?)')
      .run('owner-demo', 'shared', id, 1, 'put', payload, 'fictional-actor', 1);
    db.raw.prepare('INSERT INTO memory_facts(owner_id,collection_id,id,version,deleted,indexed_version,indexed_fingerprint,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)')
      .run('owner-demo', 'shared', id, 1, 0, 0, null, 1);
  }
  const calls = [];
  const wrapped = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const make = args => ({
        bind: (...values) => make(values),
        async all() { const result = await stmt.bind(...args).all(); calls.push({ sql, rows: result.results?.length ?? 0 }); return result; }
      });
      return make([]);
    }
  };
  const principal = { owner_id: 'owner-demo', subject: 'owner-read', collections: ['shared'], scopes: ['memory:read'] };
  const result = await listFactsAsOf(wrapped, principal, { collection: 'shared', valid_at: '2021-01-01T00:00:00Z', recorded_at: '2022-01-01T00:00:00Z', limit: 2 });
  assert.deepEqual(result.facts.map(f => f.id), ['asof.00', 'asof.01']);
  assert.equal(result.has_more, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /LIMIT \?6/);
  assert.ok(calls[0].rows <= 3, `expected at most limit+1 rows, got ${calls[0].rows}`);
});

test('Overview preflight defers deep history with one current fact, without reading chains or unsigned history', async () => {
  assert.equal(OVERVIEW_VERIFY_HISTORY_LIMIT, 2000);
  const s = await studio({ pages: [overviewPage] });
  const owner = ownerPrincipal({ collections: ['shared'] });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional history budget' });
    for (let n = 0; n < 12; n++) {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'limit.deep', content: `Fictional revision ${n}.`, expected_version: n }, { keysDir });
    }
    const calls = [];
    const wrapped = new Proxy(s.db, { get(target, prop) {
      if (prop === 'prepare') return sql => { calls.push(sql); return target.prepare(sql); };
      if (prop === 'batch') return () => assert.fail('deferred Overview must not start a full-chain batch');
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const deferred = await overviewModel(wrapped, owner, { verifyLimit: 16, attestationMode: 'strict' });
    assert.equal(deferred.totals.facts, 1);
    assert.equal(deferred.trust.status, 'deferred');
    assert.equal(deferred.trust.reason, 'OVERVIEW_HISTORY_LIMIT');
    assert.equal(deferred.trust.limit, 16);
    assert.equal(deferred.strictRecentUnavailable, true);
    assert.deepEqual(deferred.recent, []);
    assert.ok(calls.some(sql => /COUNT\(\*\).*SELECT 1 FROM memory_versions/s.test(sql) && sql.includes('LIMIT ?')));
    assert.equal(calls.some(sql => /SELECT (?:\*|r\.request_id).*FROM memory_receipts/s.test(sql)), false);
    await assert.rejects(() => verifyLocalDatabase(s.db, { collections: ['shared'], rowLimit: 16 }),
      { code: 'VERIFY_HISTORY_LIMIT' }, 'the actual verifier must also refuse a stale preflight budget');
    const full = await overviewModel(s.db, owner, { verifyLimit: 64, attestationMode: 'strict' });
    assert.equal(full.trust.status, 'verified');
    assert.equal(full.recent[0].version, 12);
  } finally { await s.cleanup(); }
});

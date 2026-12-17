/** Bitemporal as_of queries over the existing ledger tables. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalDb } from '../../local/db.mjs';
import { proposeFact, approveProposal, commitProposal, MemoryError } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { parseAsOfInstant, getFactAsOf, listFactsAsOf } from '../../src/memory/bitemporal.mjs';

const error = code => e => e instanceof MemoryError && e.code === code;
const WRITER = { owner_id: 'owner-demo', subject: 'client-a', collections: ['shared', 'other'], scopes: ['memory:read', 'memory:write'] };
const REVIEWER = { owner_id: 'owner-demo', subject: 'owner-review', collections: ['shared', 'other'], scopes: ['memory:approve'] };
const PURGER = { owner_id: 'owner-demo', subject: 'owner-purge', collections: ['shared', 'other'], scopes: ['memory:purge'] };

const T1 = Date.UTC(2025, 0, 1);
const T2 = Date.UTC(2025, 0, 2);
const T3 = Date.UTC(2025, 0, 3);
const isoT = ms => new Date(ms).toISOString();

let db;
beforeEach(async () => { db = await new LocalDb(':memory:').init(); });
afterEach(() => db.close());

async function setRecorded(collection, factId, version, ms) {
 await db.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?')
  .bind(ms, 'owner-demo', collection, factId, version).run();
}

async function putFact({ request_id, fact_id = 'preference', version = 0, content, source = 'fictional-source', observed_at = '2020-01-01T00:00:00Z', valid_from = '2020-01-01T00:00:00Z', expires_at, recorded_at_ms, collection = 'shared', actor = WRITER }) {
 const command = { collection, request_id, fact_id, operation: 'put', expected_version: version, content, source, observed_at, valid_from };
 if (expires_at !== undefined) command.expires_at = expires_at;
 const p = await proposeFact(db, actor, command);
 await approveProposal(db, REVIEWER, { collection, proposal_id: p.proposal_id, expected_digest: p.digest });
 await commitProposal(db, actor, { collection, proposal_id: p.proposal_id }, 'put');
 if (recorded_at_ms !== undefined) await setRecorded(collection, fact_id, version + 1, recorded_at_ms);
}

async function deleteFact({ request_id, fact_id = 'preference', version = 1, recorded_at_ms, collection = 'shared', actor = WRITER }) {
 const p = await proposeFact(db, actor, { collection, request_id, fact_id, operation: 'delete', expected_version: version });
 await approveProposal(db, REVIEWER, { collection, proposal_id: p.proposal_id, expected_digest: p.digest });
 await commitProposal(db, actor, { collection, proposal_id: p.proposal_id }, 'delete');
 if (recorded_at_ms !== undefined) await setRecorded(collection, fact_id, version + 1, recorded_at_ms);
}

test('parseAsOfInstant normalizes ISO dates, zones and refuses impossible dates', () => {
 assert.deepEqual(parseAsOfInstant('2026-01-01'), { iso: '2026-01-01T00:00:00.000Z', ms: Date.UTC(2026, 0, 1) });
 assert.deepEqual(parseAsOfInstant('2026-01-01T02:00:00+02:00'), { iso: '2026-01-01T00:00:00.000Z', ms: Date.UTC(2026, 0, 1) });
 assert.deepEqual(parseAsOfInstant('2026-01-01T01:00:00+0200'), { iso: '2025-12-31T23:00:00.000Z', ms: Date.UTC(2025, 11, 31, 23) });
 assert.equal(parseAsOfInstant('2026-01-01T00:00:00.5Z').iso, '2026-01-01T00:00:00.500Z');
 for (const bad of ['2026-02-30', '2026-13-01', '2026-01-01T25:00:00Z', '2026-01-01T00:00:00+15:00', 'not-a-time', '', 42]) {
  assert.throws(() => parseAsOfInstant(bad), error('INVALID_TIME'), String(bad));
 }
 assert.throws(() => parseAsOfInstant('bad', 'INVALID_RECORDED_AT'), error('INVALID_RECORDED_AT'));
});

test('getFactAsOf and listFactsAsOf select the latest version recorded at or before recorded_at', async () => {
 await putFact({ request_id: 'v1', content: 'fictional-alpha-v1', valid_from: '2020-01-01T00:00:00Z', recorded_at_ms: T1 });
 await putFact({ request_id: 'v2', fact_id: 'preference', version: 1, content: 'fictional-alpha-v2', valid_from: '2020-01-01T00:00:00Z', recorded_at_ms: T2 });
 const valid_at = '2020-06-01T00:00:00Z';

 const before = await getFactAsOf(db, WRITER, { collection: 'shared', id: 'preference', valid_at, recorded_at: isoT(T1) });
 assert.equal(before.version, 1);
 assert.equal(before.content, 'fictional-alpha-v1');
 assert.equal(before.collection, 'shared');
 assert.equal(before.recorded_at_utc, isoT(T1));
 assert.equal(before.current_version, 2);
 assert.equal(before.deleted_now, false);
 assert.deepEqual(before.as_of, { valid_at: '2020-06-01T00:00:00.000Z', recorded_at: isoT(T1) });

 const justBefore = await getFactAsOf(db, WRITER, { collection: 'shared', id: 'preference', valid_at, recorded_at: isoT(T2 - 1) });
 assert.equal(justBefore.version, 1);

 const after = await getFactAsOf(db, WRITER, { collection: 'shared', id: 'preference', valid_at: '2020-06-01T02:00:00+02:00', recorded_at: isoT(T2) });
 assert.equal(after.version, 2);
 assert.equal(after.content, 'fictional-alpha-v2');
 assert.equal(after.as_of.valid_at, '2020-06-01T00:00:00.000Z');

 const listedBefore = await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at, recorded_at: isoT(T1) });
 assert.deepEqual(listedBefore.facts.map(f => [f.id, f.version, f.content]), [['preference', 1, 'fictional-alpha-v1']]);
 assert.equal(listedBefore.collection, 'shared');
 assert.equal(listedBefore.has_more, false);
 assert.deepEqual(listedBefore.as_of, { valid_at: '2020-06-01T00:00:00.000Z', recorded_at: isoT(T1) });

 const listedAfter = await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at, recorded_at: isoT(T2) });
 assert.deepEqual(listedAfter.facts.map(f => [f.id, f.version, f.content]), [['preference', 2, 'fictional-alpha-v2']]);
});

test('validity window: future valid_from and expires_at are enforced against valid_at', async () => {
 await putFact({ request_id: 'f-1', fact_id: 'future-fact', content: 'fictional-future', valid_from: '2030-01-01T00:00:00Z', recorded_at_ms: T1 });
 await putFact({ request_id: 'e-1', fact_id: 'expiring-fact', content: 'fictional-expiring', valid_from: '2020-01-01T00:00:00Z', expires_at: '2021-01-01T00:00:00Z', recorded_at_ms: T1 });
 const recorded_at = isoT(T3);

 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'future-fact', valid_at: '2029-12-31T23:59:59Z', recorded_at }), error('NOT_CURRENT'));
 assert.equal((await getFactAsOf(db, WRITER, { collection: 'shared', id: 'future-fact', valid_at: '2030-01-01T00:00:00Z', recorded_at })).content, 'fictional-future');

 assert.equal((await getFactAsOf(db, WRITER, { collection: 'shared', id: 'expiring-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at })).content, 'fictional-expiring');
 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'expiring-fact', valid_at: '2021-01-01T00:00:00Z', recorded_at }), error('NOT_CURRENT'));
 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'expiring-fact', valid_at: '2019-12-31T23:59:59Z', recorded_at }), error('NOT_CURRENT'));

 const inside = await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at: '2020-06-01T00:00:00Z', recorded_at });
 assert.deepEqual(inside.facts.map(f => f.id), ['expiring-fact']);
 const outside = await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at: '2024-06-01T00:00:00Z', recorded_at });
 assert.deepEqual(outside.facts, []);
});

test('H3: a logically deleted fact is NOT_FOUND for memory:read readers; the owner can inspect pre-delete history explicitly', async () => {
 await putFact({ request_id: 'd-1', fact_id: 'removed', content: 'fictional-removed-v1', recorded_at_ms: T1 });
 await deleteFact({ request_id: 'd-2', fact_id: 'removed', version: 1, recorded_at_ms: T2 });
 const OWNER = { owner_id: 'owner-demo', subject: 'owner-review', collections: ['shared', 'other'], scopes: ['memory:read', 'memory:approve'] };
 const at = { collection: 'shared', id: 'removed', valid_at: '2020-06-01T00:00:00Z' };
 const list = { collection: 'shared', valid_at: '2020-06-01T00:00:00Z' };

 // reader: same contract as get_fact, whatever recorded_at says
 for (const recorded_at of [isoT(T1 - 1), isoT(T1), isoT(T2), undefined]) {
  await assert.rejects(getFactAsOf(db, WRITER, { ...at, recorded_at }), error('NOT_FOUND'));
  assert.deepEqual((await listFactsAsOf(db, WRITER, { ...list, recorded_at })).facts, []);
 }
 await assert.rejects(getFactAsOf(db, WRITER, { ...at, recorded_at: isoT(T1), include_deleted: false }), error('NOT_FOUND'));
 // include_deleted needs memory:approve on top of memory:read
 await assert.rejects(getFactAsOf(db, WRITER, { ...at, recorded_at: isoT(T1), include_deleted: true }), error('FORBIDDEN'));
 await assert.rejects(listFactsAsOf(db, WRITER, { ...list, recorded_at: isoT(T1), include_deleted: true }), error('FORBIDDEN'));
 await assert.rejects(getFactAsOf(db, OWNER, { ...at, include_deleted: 'yes' }), error('INVALID_ARGUMENTS'));
 // owner/reviewer with include_deleted: history before the delete, never after it
 await assert.rejects(getFactAsOf(db, OWNER, { ...at, recorded_at: isoT(T1 - 1), include_deleted: true }), error('NOT_FOUND'));
 const before = await getFactAsOf(db, OWNER, { ...at, recorded_at: isoT(T1), include_deleted: true });
 assert.equal(before.content, 'fictional-removed-v1');
 assert.equal(before.deleted_now, true);
 assert.equal(before.current_version, 2);
 await assert.rejects(getFactAsOf(db, OWNER, { ...at, recorded_at: isoT(T2), include_deleted: true }), error('NOT_FOUND'));
 assert.equal((await listFactsAsOf(db, OWNER, { ...list, recorded_at: isoT(T1), include_deleted: true })).facts.length, 1);
 assert.deepEqual((await listFactsAsOf(db, OWNER, { ...list, recorded_at: isoT(T2), include_deleted: true })).facts, []);
 // a purge stays unreadable even for the owner
 await purgeFact(db, { ...OWNER, scopes: [...OWNER.scopes, 'memory:purge'] }, { collection: 'shared', fact_id: 'removed' }, T3);
 await assert.rejects(getFactAsOf(db, OWNER, { ...at, recorded_at: isoT(T1), include_deleted: true }), error('NOT_FOUND'));
 assert.deepEqual((await listFactsAsOf(db, OWNER, { ...list, recorded_at: isoT(T1), include_deleted: true })).facts, []);
});

test('purge never leaks text even when recorded_at precedes the purge', async () => {
 await putFact({ request_id: 'p-1', fact_id: 'secret', content: 'fictional-purged-secret', recorded_at_ms: T1 });
 await putFact({ request_id: 'p-2', fact_id: 'secret', version: 1, content: 'fictional-purged-secret-v2', recorded_at_ms: T2 });
 await purgeFact(db, PURGER, { collection: 'shared', fact_id: 'secret' }, T3);

 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'secret', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T1) }), error('NOT_FOUND'));
 const listed = await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) });
 assert.deepEqual(listed.facts, []);
 assert.ok(!JSON.stringify(listed).includes('fictional-purged-secret'));
});

test('collection, owner and grant isolation are enforced', async () => {
 await putFact({ request_id: 'i-1', fact_id: 'other-fact', content: 'fictional-other', collection: 'other', recorded_at_ms: T1 });
 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'other-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) }), error('NOT_FOUND'));
 assert.equal((await listFactsAsOf(db, WRITER, { collection: 'shared', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) })).facts.length, 0);
 assert.equal((await getFactAsOf(db, WRITER, { collection: 'other', id: 'other-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) })).content, 'fictional-other');

 const foreignOwner = { owner_id: 'owner-other', subject: 'client-x', grants: { shared: ['memory:read'], other: ['memory:read'] } };
 await assert.rejects(getFactAsOf(db, foreignOwner, { collection: 'other', id: 'other-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) }), error('NOT_FOUND'));
 assert.equal((await listFactsAsOf(db, foreignOwner, { collection: 'other', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) })).facts.length, 0);

 const noRead = { owner_id: 'owner-demo', subject: 'client-no-read', grants: { other: ['memory:read'] } };
 assert.equal((await getFactAsOf(db, noRead, { collection: 'other', id: 'other-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) })).content, 'fictional-other');
 await assert.rejects(getFactAsOf(db, noRead, { collection: 'shared', id: 'other-fact', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) }), error('FORBIDDEN'));
 await assert.rejects(listFactsAsOf(db, noRead, { collection: 'shared', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) }), error('FORBIDDEN'));
 await assert.rejects(listFactsAsOf(db, { owner_id: 'owner-demo', subject: 'client-write-only', collections: ['shared'], scopes: ['memory:write'] }, { collection: 'shared', valid_at: '2020-06-01T00:00:00Z' }), error('FORBIDDEN'));
});

test('argument validation rejects bad keys, impossible dates and limits outside 1..50', async () => {
 const base = { collection: 'shared', valid_at: '2020-06-01T00:00:00Z' };
 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'preference' }), error('INVALID_ARGUMENTS'));
 await assert.rejects(getFactAsOf(db, WRITER, { ...base, id: 'preference', extra: 1 }), error('INVALID_ARGUMENTS'));
 await assert.rejects(getFactAsOf(db, WRITER, { ...base, id: 'bad id!' }), error('INVALID_IDENTIFIER'));
 await assert.rejects(getFactAsOf(db, WRITER, { ...base, id: 'preference', valid_at: '2026-02-30' }), error('INVALID_TIME'));
 await assert.rejects(getFactAsOf(db, WRITER, { collection: 'shared', id: 'preference', valid_at: '2020-06-01T00:00:00Z', recorded_at: '2026-13-01T00:00:00Z' }), error('INVALID_TIME'));

 await assert.rejects(listFactsAsOf(db, WRITER, { collection: 'shared' }), error('INVALID_ARGUMENTS'));
 await assert.rejects(listFactsAsOf(db, WRITER, { ...base, extra: 1 }), error('INVALID_ARGUMENTS'));
 await assert.rejects(listFactsAsOf(db, WRITER, { ...base, valid_at: 'not-a-time' }), error('INVALID_TIME'));
 for (const limit of [0, 51, -1, 2.5, '10']) {
  await assert.rejects(listFactsAsOf(db, WRITER, { ...base, limit }), error('INVALID_LIMIT'), String(limit));
 }
});

test('listFactsAsOf orders by fact_id and paginates with has_more after filtering validity', async () => {
 for (let i = 1; i <= 5; i++) {
  await putFact({ request_id: `page-${i}`, fact_id: `f-${String(i).padStart(2, '0')}`, content: `fictional-fact-${i}`, recorded_at_ms: T1 });
 }
 await putFact({ request_id: 'page-expired', fact_id: 'f-00', content: 'fictional-expired', valid_from: '2018-01-01T00:00:00Z', expires_at: '2019-01-01T00:00:00Z', recorded_at_ms: T1 });
 const base = { collection: 'shared', valid_at: '2020-06-01T00:00:00Z', recorded_at: isoT(T2) };

 const first = await listFactsAsOf(db, WRITER, { ...base, limit: 2 });
 assert.deepEqual(first.facts.map(f => f.id), ['f-01', 'f-02']);
 assert.equal(first.has_more, true);

 const four = await listFactsAsOf(db, WRITER, { ...base, limit: 4 });
 assert.deepEqual(four.facts.map(f => f.id), ['f-01', 'f-02', 'f-03', 'f-04']);
 assert.equal(four.has_more, true);

 const all = await listFactsAsOf(db, WRITER, { ...base, limit: 5 });
 assert.deepEqual(all.facts.map(f => f.id), ['f-01', 'f-02', 'f-03', 'f-04', 'f-05']);
 assert.equal(all.has_more, false);
 assert.ok(all.facts.every(f => f.as_of.valid_at === '2020-06-01T00:00:00.000Z' && f.as_of.recorded_at === isoT(T2)));

 const single = await listFactsAsOf(db, WRITER, { ...base, limit: 1 });
 assert.deepEqual(single.facts.map(f => f.id), ['f-01']);
 assert.equal(single.has_more, true);

 const defaulted = await listFactsAsOf(db, WRITER, base);
 assert.equal(defaulted.facts.length, 5);
 assert.equal(defaulted.has_more, false);
});

test('L2: a timezone offset with minutes above 59 is refused by as-of parsing and by the ledger', async () => {
 assert.throws(() => parseAsOfInstant('2025-01-01T00:00:00+01:75'), error('INVALID_TIME'));
 assert.throws(() => parseAsOfInstant('2025-01-01T00:00:00+15:00'), error('INVALID_TIME'));
 assert.equal(parseAsOfInstant('2025-01-01T00:00:00+01:30').iso, '2024-12-31T22:30:00.000Z');
 await assert.rejects(proposeFact(db, WRITER, { collection: 'shared', request_id: 'bad-tz', fact_id: 'f-tz', operation: 'put', expected_version: 0,
  content: 'fictional', source: 'fictional-source', observed_at: '2020-01-01T00:00:00+01:75', valid_from: '2020-01-01T00:00:00Z' }), error('INVALID_TIME'));
});

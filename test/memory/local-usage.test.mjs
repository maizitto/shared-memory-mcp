/** Local usage telemetry and dead-memory detector. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalDb } from '../../local/db.mjs';
import {
  LOCAL_USAGE_SCHEMA, installLocalUsageSchema, recordFactRead, recordSearchHits,
  getUsageReport, purgeUsageForFact,
} from '../../local/usage.mjs';

const OWNER = 'local-owner', COL = 'shared', DAY = 86400000;
let db;
beforeEach(async () => {
  db = await new LocalDb(':memory:').init();
  await installLocalUsageSchema(db);
});
afterEach(() => db.close());

test('installLocalUsageSchema creates the local usage table', async () => {
  assert.match(LOCAL_USAGE_SCHEMA, /CREATE TABLE IF NOT EXISTS memory_local_usage/);
  const row = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_local_usage'").get();
  assert.ok(row);
});

test('recordFactRead and recordSearchHits accumulate counters and last access', async () => {
  const now = 1800000000000;
  const first = await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', now: now - 1000 });
  assert.equal(first.read_count, 1);
  assert.equal(first.last_accessed_ms, now - 1000);
  const second = await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', now });
  assert.equal(second.read_count, 2);
  assert.equal(second.search_hit_count, 0);
  assert.equal(second.last_accessed_ms, now);

  const hits = await recordSearchHits(db, { owner_id: OWNER, collection_id: COL, fact_ids: ['fact-a', 'fact-a', 'fact-b'], now: now + 10 });
  assert.equal(hits.recorded, 2);
  const more = await recordSearchHits(db, { owner_id: OWNER, collection_id: COL, fact_ids: ['fact-b'], now: now + 20 });
  assert.equal(more.recorded, 1);
  const rowA = db.raw.prepare("SELECT * FROM memory_local_usage WHERE fact_id='fact-a'").get();
  assert.equal(rowA.read_count, 2);
  assert.equal(rowA.search_hit_count, 1);
  assert.equal(rowA.last_accessed_ms, now + 10);
  const rowB = db.raw.prepare("SELECT * FROM memory_local_usage WHERE fact_id='fact-b'").get();
  assert.equal(rowB.read_count, 0);
  assert.equal(rowB.search_hit_count, 2);
  assert.equal(rowB.last_accessed_ms, now + 20);
});

test('getUsageReport separates never_accessed, accessed, cold_facts and top_accessed', async () => {
  const now = 1800000000000;
  await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'f-recent', now: now - 500 });
  await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'f-recent', now: now - 400 });
  await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'f-old', now: now - 100 * DAY });
  await recordSearchHits(db, { owner_id: OWNER, collection_id: COL, fact_ids: ['f-search'], now: now - 1000 });
  await recordSearchHits(db, { owner_id: OWNER, collection_id: COL, fact_ids: ['f-search'], now: now - 900 });

  const currentRows = [
    { id: 'f-recent', recorded_at_ms: now - 200 * DAY },
    { id: 'f-old', recorded_at_ms: now - 200 * DAY },
    { id: 'f-never', recorded_at_ms: now - 200 * DAY },
    { id: 'f-search', recorded_at_ms: now - 200 * DAY },
    { id: 'f-extra', recorded_at_ms: now - 200 * DAY },
  ];
  const report = await getUsageReport(db, { owner_id: OWNER, collection_id: COL, currentRows, unusedDays: 90, now });
  assert.equal(report.total_facts, 5);
  assert.equal(report.accessed_facts, 3);
  assert.deepEqual(report.never_accessed, ['f-extra', 'f-never']);
  assert.deepEqual(report.cold_facts, ['f-extra', 'f-never', 'f-old']);
  assert.deepEqual(report.top_accessed.map(f => [f.fact_id, f.read_count, f.search_hit_count]), [
    ['f-recent', 2, 0], ['f-search', 0, 2], ['f-old', 1, 0],
  ]);

  const relaxed = await getUsageReport(db, { owner_id: OWNER, collection_id: COL, currentRows, unusedDays: 5000, now });
  assert.deepEqual(relaxed.cold_facts, []);
});

test('purgeUsageForFact removes the telemetry row for a purged fact', async () => {
  const now = 1800000000000;
  await recordFactRead(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-gone', now });
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_usage WHERE fact_id='fact-gone'").get().n, 1);
  assert.deepEqual(await purgeUsageForFact(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-gone' }), { fact_id: 'fact-gone', deleted: true });
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_usage WHERE fact_id='fact-gone'").get().n, 0);
  assert.deepEqual(await purgeUsageForFact(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-gone' }), { fact_id: 'fact-gone', deleted: false });
});

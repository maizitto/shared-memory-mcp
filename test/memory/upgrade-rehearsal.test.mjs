import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { LocalDb, openLocalDb } from '../../local/db.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { approveProposal, commitProposal, getFact, proposeFact } from '../../src/memory/ledger.mjs';
import { verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';

const fixture = new URL('../fixtures/legacy/0001_bootstrap-v0.8.0.sql', import.meta.url);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const tables = ['memory_proposals', 'memory_approvals', 'memory_versions', 'memory_receipts',
  'memory_client_grants', 'memory_clients', 'memory_purges'];
const rows = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }));
const snapshot = db => Object.fromEntries(tables.map(table => [table, rows(db, table)]));

test('0.8 purge redaction is completed once, never on a later verification failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-legacy-purge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'copy.sqlite');
  const db = new LocalDb(path);
  const collection = 'shared', fact_id = 'scope.retired';
  const writer = assistantPrincipal({ client: 'fictional-observatory', collections: [collection] });
  const owner = ownerPrincipal({ collections: [collection] });
  try {
    db.raw.exec(await readFile(fixture, 'utf8'));
    const p = await proposeFact(db, writer, { collection, fact_id, operation: 'put',
      expected_version: 0, content: 'Fictional telescope', source: 'Test log' });
    const ref = { collection, proposal_id: p.proposal_id };
    await approveProposal(db, owner, { ...ref, expected_digest: p.digest });
    await commitProposal(db, writer, ref, 'put');
    await purgeFact(db, owner, { collection, fact_id });
    // v0.8.0 redacted only the digest on this row.
    db.raw.prepare('UPDATE memory_receipts SET actor=?').run(writer.subject);
  } finally { db.close(); }
  const upgraded = await openLocalDb(path);
  try {
    assert.equal(rows(upgraded.raw, 'memory_receipts')[0].actor, 'purged');
    assert.equal((await verifyCollectionChain(upgraded, owner.owner_id, collection)).status, 'unsigned');
    upgraded.raw.exec("UPDATE memory_receipts SET actor='unexpected'");
  } finally { upgraded.close(); }
  const reopened = await openLocalDb(path);
  try {
    const result = await verifyCollectionChain(reopened, owner.owner_id, collection);
    assert.equal(result.status, 'tampered');
    assert.ok(result.issues.some(issue => issue.code === 'CHAIN_HASH_MISMATCH'));
  } finally { reopened.close(); }
});

test('offline 0.8.0 upgrade on a copy and operator return to the untouched snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'old.sqlite'), backup = join(dir, 'backup.sqlite');
  const candidate = join(dir, 'candidate.sqlite'), restored = join(dir, 'restored.sqlite');
  const ddl = await readFile(fixture);
  assert.equal(digest(ddl), 'b1279a71884ece20af3a45d74613f6b4385cf0bf46aad3376b626d91ca3265ab');

  // The actual historical schema and triggers create the old ledger; no current init yet.
  const old = new LocalDb(source);
  let before;
  try {
    old.raw.exec(ddl.toString());
    const owner = ownerPrincipal({ collections: ['shared'] });
    const writer = assistantPrincipal({ client: 'fictional-observatory', collections: ['shared'] });
    async function commit(fact_id, operation, expected_version, content) {
      const p = await proposeFact(old, writer, {
        collection: 'shared', fact_id, operation, expected_version,
        ...(operation === 'put' ? { content, source: 'fictional observatory log', observed_at: '2020-01-01' } : {})
      });
      await approveProposal(old, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
      await commitProposal(old, writer, { collection: 'shared', proposal_id: p.proposal_id }, operation);
    }
    await commit('scope.dome', 'put', 0, 'The fictional dome is blue.');
    await commit('scope.dome', 'put', 1, 'The fictional dome is green.');
    await commit('scope.retired', 'put', 0, 'The fictional old lens is retired.');
    await commit('scope.retired', 'delete', 1);
    old.raw.prepare('INSERT INTO memory_purges VALUES (?,?,?,?,?,?)')
      .run('local-owner', 'shared', 'scope.purged', 2, 'fictional-owner', 1600000000000);
    old.raw.prepare('INSERT INTO memory_clients VALUES (?,?,?,?,?,NULL)')
      .run('fictional-client', 'fictional reader', 'a'.repeat(64), 'memory:read', 1600000000000);
    old.raw.prepare('INSERT INTO memory_client_grants VALUES (?,?,?)')
      .run('fictional-client', 'shared', 'memory:read');
    before = snapshot(old.raw);
    assert.equal(before.memory_receipts.length, 4);
    assert.deepEqual({ ...old.raw.prepare("SELECT version,deleted FROM memory_facts WHERE id='scope.retired'").get() },
      { version: 2, deleted: 1 });
    const checkpoint = old.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.equal(checkpoint.busy, 0);
    assert.equal(checkpoint.log, checkpoint.checkpointed);
  } finally { old.close(); }
  // All handles are closed, and the checkpoint succeeded before copying the main file.
  await assert.rejects(stat(`${source}-wal`), { code: 'ENOENT' });
  await copyFile(source, backup);
  await copyFile(backup, candidate);
  const backupHash = digest(await readFile(backup));

  let migrated = await openLocalDb(candidate);
  let upgradedHeads, upgradedSchema;
  try {
    assert.deepEqual(snapshot(migrated.raw), before);
    assert.match(migrated.raw.prepare("SELECT sql FROM sqlite_master WHERE name='memory_commit_guard'").get().sql,
      /memory_collection_settings/);
    const reader = { owner_id: 'local-owner', subject: 'fictional-client', grants: { shared: ['memory:read'] } };
    assert.equal((await getFact(migrated, reader, { collection: 'shared', id: 'scope.dome' })).content, 'The fictional dome is green.');
    assert.equal((await getFact(migrated, reader, { collection: 'shared', id: 'scope.dome', version: 1 })).content, 'The fictional dome is blue.');
    await assert.rejects(getFact(migrated, reader, { collection: 'shared', id: 'scope.retired' }), { code: 'NOT_FOUND' });
    await assert.rejects(getFact(migrated, reader, { collection: 'other', id: 'scope.dome' }), { code: 'FORBIDDEN' });
    assert.equal(migrated.raw.prepare("SELECT COUNT(*) AS n FROM memory_receipt_attestations").get().n, 0);
    upgradedHeads = rows(migrated.raw, 'memory_facts');
    upgradedSchema = rows(migrated.raw, 'sqlite_schema');
  } finally { migrated.close(); }
  migrated = await openLocalDb(candidate);
  try {
    assert.deepEqual(snapshot(migrated.raw), before);
    assert.deepEqual(rows(migrated.raw, 'memory_facts'), upgradedHeads);
    assert.deepEqual(rows(migrated.raw, 'sqlite_schema'), upgradedSchema);
  } finally { migrated.close(); }

  // Operator rejects the candidate; restore a fresh copy, not a downgrade of candidate.
  assert.equal(digest(await readFile(backup)), backupHash);
  assert.equal(digest(await readFile(source)), backupHash);
  await copyFile(backup, restored);
  assert.equal(digest(await readFile(restored)), backupHash);
  const recovered = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(snapshot(recovered), before);
    assert.doesNotMatch(recovered.prepare("SELECT sql FROM sqlite_master WHERE name='memory_commit_guard'").get().sql,
      /memory_collection_settings/);
    assert.deepEqual({ ...recovered.prepare("SELECT version,deleted FROM memory_facts WHERE id='scope.retired'").get() },
      { version: 2, deleted: 1 });
  } finally { recovered.close(); }
});

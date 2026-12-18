/** M12: verifiable collection recovery distinct from logical restore, no exported secrets, bounded lexical reindex. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RecoverySqlite } from '../../src/memory/recovery/sqlite.mjs';
import { installSchema } from '../../src/memory/schema.mjs';
import { RETENTION_SCHEMA, exportCollection, purgeFact, restoreCollection } from '../../src/memory/retention.mjs';
import { proposeFact, approveProposal, commitProposal, normalizeCommand, hash } from '../../src/memory/ledger.mjs';
import { generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, attachPurgeAttestation, verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { canonicalExport } from '../../src/memory/recovery/archive.mjs';
import {
  VERIFIABLE_EXPORT_FORMAT, exportVerifiableCollection, validateVerifiableExport, restoreVerifiableCollection
} from '../../src/memory/recovery/verifiable.mjs';

const run = promisify(execFile);
const CLI = new URL('../../src/memory/recovery/cli.mjs', import.meta.url).pathname;
const OWNER = 'owner-demo', COL = 'shared';
const writer = { owner_id: OWNER, subject: 'client-write', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const reviewer = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export', 'memory:restore'] };

let dir;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'memory-verifiable-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function fresh(path = ':memory:') {
  const db = new RecoverySqlite(path);
  await installSchema(db);
  for (const sql of RETENTION_SCHEMA) await db.prepare(sql).run();
  return db;
}
async function put(db, id, content, expectedVersion = 0, extra = {}) {
  const p = await proposeFact(db, writer, { collection: COL, fact_id: id, operation: 'put', expected_version: expectedVersion, content, source: 'fictional-recovery', observed_at: '2020-01-01', ...extra });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  return commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put');
}
async function sample(db) {
  const kp = await generateOwnerKeyPair();
  let signedAt = 100;
  await registerOwnerKey(db, reviewer, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional recovery key' }, 50);
  const sign = async (requestId) => attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: requestId, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  // Signed active history, logical delete, purge history and one unsigned legacy fact.
  let p = await proposeFact(db, writer, { collection: COL, request_id: 'req-active-1', fact_id: 'doc.active', operation: 'put', expected_version: 0, content: 'fictional original', source: 'fictional-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-active-1');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-active-2', fact_id: 'doc.active', operation: 'put', expected_version: 1, content: 'fictional corrected', source: 'fictional-recovery', observed_at: '2020-01-02' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-active-2');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-del', fact_id: 'doc.deleted', operation: 'put', expected_version: 0, content: 'fictional deleted', source: 'fictional-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-del');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-del-2', fact_id: 'doc.deleted', operation: 'delete', expected_version: 1 });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'delete'); await sign('req-del-2');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-purge', fact_id: 'doc.purged', operation: 'put', expected_version: 0, content: 'FICTIONAL_PURGED_TEXT', source: 'fictional-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-purge');
  await purgeFact(db, reviewer, { collection: COL, fact_id: 'doc.purged' }, 500);
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'doc.purged', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  // A legacy unsigned fact is preserved as canonical history (chain status partial after restore).
  await put(db, 'doc.unsigned', 'fictional unsigned legacy');
  await db.prepare('INSERT INTO memory_collection_settings(owner_id,collection_id,capacity,updated_at_ms) VALUES(?,?,?,?)').bind(OWNER, COL, 350, 1).run();
  return kp;
}

test('M12 verifiable export restores receipts, keys, purge attestations and capacity without private secrets', async () => {
  const source = await fresh();
  try {
    await sample(source);
    const archive = await exportVerifiableCollection(source, reviewer, { collection: COL }, 1000);
    assert.equal(archive.format, VERIFIABLE_EXPORT_FORMAT);
    assert.equal(archive.capacity, 350);
    const text = JSON.stringify(archive);
    assert.equal(/private_jwk|passphrase|token|"d":/.test(text), false, 'no private key or secret material in the archive');
    assert.equal(archive.keys.length, 1);
    assert.equal(archive.keys[0].public_jwk.d, undefined);
    assert.equal(archive.receipts.length, 6);
    assert.equal(archive.receipt_attestations.length, 5);
    assert.equal(archive.purge_attestations.length, 1);
    const logical = await exportCollection(source, reviewer, { collection: COL });
    assert.equal(archive.canonical_sha256, logical.sha256);
    const summary = await validateVerifiableExport(reviewer, archive);
    assert.deepEqual([summary.verified_count, summary.unsigned_count, summary.purged_count], [4, 1, 1]);

    // Restoring into a clean database reconstructs the ledger chain, receipts, keys and capacity.
    const target = await fresh();
    try {
      const restored = await restoreVerifiableCollection(target, reviewer, archive, 2000);
      assert.equal(restored.status, 'verifiable_restored');
      assert.equal(restored.capacity, 350);
      assert.equal((await exportCollection(target, reviewer, { collection: COL })).sha256, archive.canonical_sha256);
      assert.equal((await target.prepare('SELECT capacity FROM memory_collection_settings WHERE owner_id=? AND collection_id=?').bind(OWNER, COL).first()).capacity, 350);
      const chain = await verifyCollectionChain(target, OWNER, COL);
      assert.equal(chain.status, 'partial'); // the unsigned legacy fact is reported, never hidden
      assert.equal(chain.unsigned_count, 1);
      assert.equal(chain.verified_count, 4);
      assert.equal(chain.purged_count, 1);
      assert.equal(chain.tip_seq, 6);
      assert.equal(chain.tip_hash, summary.tip_hash);
      assert.equal(JSON.stringify(chain.issues).includes('ORPHAN_VERSION'), false);
      assert.equal(JSON.stringify(chain.issues).includes('UNATTESTED_HEAD'), false);
      // The canonical commit triggers are restored and normal writes still work after recovery.
      const after = await proposeFact(target, writer, { collection: COL, request_id: 'req-after-restore', fact_id: 'doc.after', operation: 'put', expected_version: 0, content: 'fictional after restore', source: 'fictional-recovery', observed_at: '2020-01-03' });
      await approveProposal(target, reviewer, { collection: COL, proposal_id: after.proposal_id, expected_digest: after.digest });
      assert.equal((await commitProposal(target, writer, { collection: COL, proposal_id: after.proposal_id }, 'put')).status, 'stored');
      assert.equal((await target.prepare("SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id='doc.after'").bind(OWNER, COL).first()).version, 1);
      await assert.rejects(restoreVerifiableCollection(target, reviewer, archive), error => error.code === 'COLLECTION_NOT_EMPTY');
    } finally { target.close(); }
  } finally { source.close(); }
});

test('M12 verifiable archive rejects tampering, private key fields and capacity below occupancy before writing', async () => {
  const source = await fresh();
  try {
    await sample(source);
    const archive = await exportVerifiableCollection(source, reviewer, { collection: COL }, 1000);
    const rehash = async data => { data.sha256 = await hash(JSON.stringify({
      format: data.format, format_version: data.format_version, exported_at_utc: data.exported_at_utc,
      owner_id: data.owner_id, collection: data.collection, canonical_sha256: data.canonical_sha256,
      capacity: data.capacity, keys: data.keys, receipts: data.receipts,
      receipt_attestations: data.receipt_attestations, purge_attestations: data.purge_attestations,
      facts: data.facts, purged: data.purged
    })); return data; };
    const badSig = structuredClone(archive); badSig.receipt_attestations[0].signature_b64 = 'A'.repeat(86); await rehash(badSig);
    await assert.rejects(validateVerifiableExport(reviewer, badSig), error => error.code === 'INVALID_VERIFIABLE_EXPORT');
    const privateKey = structuredClone(archive); privateKey.keys[0].public_jwk = { ...privateKey.keys[0].public_jwk, d: 'x' }; await rehash(privateKey);
    await assert.rejects(validateVerifiableExport(reviewer, privateKey), error => error.code === 'INVALID_VERIFIABLE_EXPORT');
    const lowCapacity = structuredClone(archive); lowCapacity.capacity = 1; await rehash(lowCapacity);
    await assert.rejects(validateVerifiableExport(reviewer, lowCapacity), error => error.code === 'INVALID_VERIFIABLE_EXPORT');
    const target = await fresh();
    try {
      await assert.rejects(restoreVerifiableCollection(target, reviewer, badSig), error => error.code === 'INVALID_VERIFIABLE_EXPORT');
      assert.equal((await target.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0);
      assert.equal((await target.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
    } finally { target.close(); }
  } finally { source.close(); }
});

test('M12 offline CLI: backup-verifiable, restore-verifiable and verify-verifiable keep logical and verifiable paths distinct', async () => {
  const sourcePath = join(dir, 'source.sqlite');
  const source = await fresh(sourcePath);
  await sample(source);
  source.close();
  const archivePath = join(dir, 'verifiable.json');
  const call = async (...args) => JSON.parse((await run(process.execPath, [CLI, ...args], { maxBuffer: 8 * 1024 * 1024 })).stdout);
  const packed = await call('backup-verifiable', '--database', sourcePath, '--owner', OWNER, '--collection', COL, '--output', archivePath);
  assert.equal(packed.status, 'verifiable_packed');
  assert.equal(packed.capacity, 350);
  assert.equal(packed.receipts, 6);
  assert.equal((await stat(archivePath)).mode & 0o777, 0o600);
  const rawArchive = await readFile(archivePath, 'utf8');
  assert.equal(/FICTIONAL_PURGED_TEXT|private_jwk|passphrase/.test(rawArchive), false);

  const target = join(dir, 'restored-verifiable');
  const restored = await call('restore-verifiable', '--archive', archivePath, '--owner', OWNER, '--collection', COL, '--target', target);
  assert.equal(restored.status, 'verifiable_restored');
  assert.equal(restored.chain_status, 'partial');
  assert.equal(restored.capacity, 350);
  assert.equal(restored.lexical_pending, 0);
  assert.equal(restored.lexical_complete, true);
  assert.equal(restored.authentication_restored, false);
  assert.equal((await stat(join(target, 'memory.sqlite'))).mode & 0o777, 0o600);
  const verified = await call('verify-verifiable', '--archive', archivePath, '--owner', OWNER, '--collection', COL, '--target', target);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.canonical_matches, true);
  assert.equal(verified.capacity_matches, true);
  assert.equal(verified.attestation_status, 'partial');

  // Logical restore remains the separate canonical-only path and does not claim attestation recovery.
  const logicalTarget = join(dir, 'restored-logical');
  const logicalBundle = join(dir, 'logical-bundle');
  await call('backup', '--database', sourcePath, '--owner', OWNER, '--collection', COL, '--output', logicalBundle);
  const logicalRestored = await call('restore', '--bundle', logicalBundle, '--owner', OWNER, '--collection', COL, '--target', logicalTarget);
  assert.equal(logicalRestored.status, 'canonical_restored');
  assert.equal(logicalRestored.authentication_restored, false);
});

test('M12 lexical rebuild drains beyond the old 201-tick cycle for a larger collection', async () => {
  const count = 205;
  const facts = Array.from({ length: count }, (_, i) => {
    const id = `doc.${String(i).padStart(3, '0')}`;
    const payload = normalizeCommand({ collection: COL, request_id: `req-${i}`, fact_id: id, operation: 'put', expected_version: 0, content: `fictional lexical rebuild fact ${i}`, source: 'fictional', observed_at: '2020-01-01' });
    return { id, head_version: 1, deleted: false, versions: [{ version: 1, operation: 'put', payload, actor: 'test', recorded_at_ms: 1 }] };
  });
  const data = { format: 'persistent-memory-export', format_version: 1, owner_id: OWNER, collection: COL, facts, purged: [] };
  data.sha256 = await hash(canonicalExport(data));
  const target = join(dir, 'large-target');
  await mkdir(target, { mode: 0o700 });
  const db = await fresh(join(target, 'memory.sqlite'));
  try { await restoreCollection(db, reviewer, data); } finally { db.close(); }
  const result = JSON.parse((await run(process.execPath, [CLI, 'rebuild-lexical', '--owner', OWNER, '--collection', COL, '--target', target], { maxBuffer: 2 * 1024 * 1024 })).stdout);
  assert.equal(result.status, 'lexical_rebuild_checked');
  assert.equal(result.active_heads, count);
  assert.equal(result.lexical_pending, 0);
  assert.equal(result.lexical_complete, true);
  assert.ok(result.lexical_ticks > 201, `expected more than 201 ticks, got ${result.lexical_ticks}`);
});

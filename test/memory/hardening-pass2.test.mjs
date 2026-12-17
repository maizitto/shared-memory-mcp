/** Hardening pass 2 regressions (N4, H8, L6, L7). Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { createLocalKey, loadLocalSigner } from '../../local/keys.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { purgeFactDirect } from '../../local/studio/actions.mjs';
import { proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { resolveDependencyClosure } from '../../src/memory/evidence.mjs';
import { studio, location } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const OWNER = ownerPrincipal({ collections: ['shared'] });

test('N4: strict mode fails closed on re-read and verify faults, rejects rolled-back heads, and allows explicit historical versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-n4-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'n4 fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.signed', content: 'Fictional Aurora signed fact.' }, undefined, { signer });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.unsigned', content: 'Fictional Orion unsigned fact.' });
    const strict = createLocalContext(db, { client: 'n4-test', collections: ['shared'], attestationMode: 'strict' });

    // Fault on the second collection re-read (the strict filter's read), never leaking Orion.
    const originalPrepare = db.prepare.bind(db);
    let collectionReads = 0;
    db.prepare = (sql, ...rest) => {
      if (sql.includes('ORDER BY f.id LIMIT') && ++collectionReads === 2) throw new Error('fixture read fault');
      return originalPrepare(sql, ...rest);
    };
    const collectionRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'memory://shared' } }), strict);
    db.prepare = originalPrepare;
    const collectionMsg = JSON.parse(collectionRaw);
    assert.equal(collectionMsg.error?.code, -32001);
    assert.equal(collectionMsg.error?.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(collectionRaw, /Orion/);

    // Fault during pointwise verification of one signed resource: clean tampered error, no text.
    let failReceipts = true;
    db.prepare = (sql, ...rest) => {
      if (failReceipts && sql.includes('FROM memory_receipts')) throw new Error('fixture verify fault');
      return originalPrepare(sql, ...rest);
    };
    const singleRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'memory://shared/n4.signed' } }), strict);
    db.prepare = originalPrepare;
    const singleMsg = JSON.parse(singleRaw);
    assert.equal(singleMsg.error?.code, -32001);
    assert.equal(singleMsg.error?.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(singleRaw, /Aurora/);

    // Rolled-back head: an authentic old version must not pass as the current head; explicit version=1 still reads.
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.rollback', content: 'Fictional Vega first.' }, undefined, { signer });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.rollback', content: 'Fictional Vega second.' }, undefined, { signer });
    db.raw.exec("UPDATE memory_facts SET version=1 WHERE owner_id='local-owner' AND collection_id='shared' AND id='n4.rollback'");
    const currentRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.rollback' } } }), strict);
    const currentMsg = JSON.parse(currentRaw);
    assert.equal(currentMsg.result?.isError, true);
    assert.equal(currentMsg.result?.structuredContent?.error, 'TAMPERED_RECORD');
    assert.equal(currentMsg.result?.structuredContent?.reason, 'HEAD_VERSION_ROLLBACK');
    assert.doesNotMatch(currentRaw, /Vega first/);
    const historicalRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.rollback', version: 1 } } }), strict);
    const historicalMsg = JSON.parse(historicalRaw);
    assert.equal(historicalMsg.result?.isError, false);
    assert.equal(historicalMsg.result?.structuredContent?.content, 'Fictional Vega first.');
    assert.equal(historicalMsg.result?.structuredContent?.attestation?.status, 'verified');
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H8: Studio Library and Inbox redirect to *_unsigned notices when receipt signing fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h8-'));
  const keysDir = join(root, 'locked-keys');
  const t = await studio({ pages: [library, inbox], keysDir });
  try {
    // Encrypted key without passphrase: the record saves, but signing fails with a warning.
    await createLocalKey(t.db, { keysDir, label: 'fictional locked key', passphrase: 'fictional passphrase' });
    const saved = await t.post('/library/save', {
      collection: 'shared', fact_id: 'h8.unsigned', expected_version: '0', content: 'Fictional H8 unsigned save.', source: 'h8 test'
    });
    assert.equal(saved.status, 303);
    const savedUrl = location(saved);
    assert.equal(savedUrl.searchParams.get('notice'), 'saved_unsigned');
    const savedPage = await (await t.get(savedUrl.pathname + savedUrl.search)).text();
    assert.match(savedPage, /Saved, but receipt signing failed \(record is unsigned\)\./);

    const p = await t.propose('h8.inbox.unsigned', 'Fictional H8 inbox fact.');
    const approved = await t.post('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
    assert.equal(approved.status, 303);
    const approvedUrl = location(approved);
    assert.equal(approvedUrl.searchParams.get('notice'), 'approved_unsigned');
    const approvedPage = await (await t.get(approvedUrl.pathname + approvedUrl.search)).text();
    assert.match(approvedPage, /Proposal approved and saved, but receipt signing failed \(record is unsigned\)\./);
    const attested = await t.db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first();
    assert.equal(attested.n, 0);
  } finally {
    await t.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('H8: purgeFactDirect signs an already_purged fact idempotently when its purge attestation is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h8-purge-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    const key = await createLocalKey(db, { keysDir, label: 'fictional purge key' });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h8.purged', content: 'Fictional H8 purge retry.' });
    await purgeFact(db, OWNER, { collection: 'shared', fact_id: 'h8.purged' });
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purge_attestations').first()).n, 0);

    const base = { collection: 'shared', fact_id: 'h8.purged', expected_version: 1, confirm: 'permanent' };
    const resumed = await purgeFactDirect(db, OWNER, base, { keysDir });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.already_purged, true);
    assert.equal(resumed.signed, true);
    const attestations = await db.prepare('SELECT key_id, seq FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(OWNER.owner_id, 'shared', 'h8.purged').all();
    assert.equal(attestations.results.length, 1);
    assert.equal(attestations.results[0].key_id, key.key_id);

    const again = await purgeFactDirect(db, OWNER, base, { keysDir });
    assert.equal(again.ok, true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purge_attestations').first()).n, 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('L6: resolveDependencyClosure re-expands a node first reached at maxDepth when it reappears shallower', () => {
  const row = (id, payload) => ({ id, version: 1, deleted: 0, payload_json: JSON.stringify({ content: `fictional-${id}`, ...payload }) });
  const rowsById = new Map([
    ['A', row('A', { links: [{ target_id: 'X', type: 'depends_on' }] })],
    ['X', row('X', { links: [{ target_id: 'Y', type: 'depends_on' }] })],
    ['Y', row('Y', {})]
  ]);
  const result = resolveDependencyClosure(['A', 'X'], rowsById, { maxDepth: 1 });
  assert.ok(result.ordered_ids.includes('Y'), 'Y must be included after X is re-expanded as a direct seed');
  assert.ok(result.ordered_ids.indexOf('Y') < result.ordered_ids.indexOf('X'));
  assert.deepEqual(result.dependencies_added, ['Y']);
  assert.deepEqual(result.depth_truncated, []);

  const truncated = resolveDependencyClosure(['A'], new Map([
    ['A', row('A', { links: [{ target_id: 'B', type: 'depends_on' }] })],
    ['B', row('B', { links: [{ target_id: 'C', type: 'depends_on' }] })],
    ['C', row('C', {})]
  ]), { maxDepth: 1 });
  assert.deepEqual(truncated.ordered_ids, ['B', 'A']);
  assert.deepEqual(truncated.depth_truncated, ['B']);
});

test('L7: verify-evidence marks unverifiable witnesses as incomplete in JSON and text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hardening-l7-'));
  const dbPath = join(dir, 'memory.db');
  const workspace = join(dir, 'workspace');
  const outside = join(dir, 'outside.txt');
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(outside, 'fictional outside file\n');
    await symlink(outside, join(workspace, 'link.txt'));
    const db = await openLocalDb(dbPath);
    try {
      const writer = assistantPrincipal({ collections: ['shared'] });
      const owner = ownerPrincipal({ collections: ['shared'] });
      const proposal = await proposeFact(db, writer, {
        collection: 'shared', fact_id: 'l7.fact', operation: 'put', expected_version: 0,
        content: 'Fictional L7 unverifiable witness fact.', source: 'l7 fixture',
        observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z',
        witnesses: [{ kind: 'file_exists', path: 'link.txt' }]
      });
      const written = await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: proposal.proposal_id, expected_digest: proposal.digest }] });
      assert.ok(written.written.includes(proposal.proposal_id));
    } finally { db.close(); }

    const run = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'verify-evidence', '--workspace', workspace, '--json', '--db', dbPath], {
      encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.drifted, false);
    assert.equal(report.complete, false);
    assert.equal(report.unverifiable_count, 1);
    assert.equal(report.summary.workspace_unverifiable, 1);

    const text = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'verify-evidence', '--workspace', workspace, '--db', dbPath], {
      encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
    });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /INCOMPLETE: 1 unverifiable witness\(es\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

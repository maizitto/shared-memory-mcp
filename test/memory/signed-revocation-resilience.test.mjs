/** R4/R5 resilience: isolated temp SQLite, simulated child-only crash and deterministic concurrency/history. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import {
  evaluateSignedRevocationImport, applySignedRevocationImport
} from '../../local/signed-revocation-import.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import {
  generateOwnerKeyPair, publicKeyFingerprint, registerOwnerKey, revokeOwnerKey,
  attachReceiptAttestation, verifyCollectionChain
} from '../../src/memory/attestation.mjs';
import {
  SIGNED_REVOCATION_ALG, SIGNED_REVOCATION_KIND, SIGNED_REVOCATION_VERSION,
  signSignedRevocation, signedRevocationDigest
} from '../../src/memory/signed-revocation.mjs';
import { writer, reviewer as owner } from './testkit.mjs';

const OWNER = 'owner-demo', SHARED = 'shared';
const client = writer();
const DB_MODULE_URL = new URL('../../local/db.mjs', import.meta.url).href;
const IMPORT_MODULE_URL = new URL('../../local/signed-revocation-import.mjs', import.meta.url).href;

const put = (request_id, fact_id, content, expected_version = 0) => ({
  collection: SHARED, request_id, fact_id, operation: 'put', expected_version,
  content, source: 'fictional-signed-revocation-resilience',
  observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z'
});
const chainHash = (db, seq) => {
  const row = db.raw.prepare('SELECT chain_hash FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND seq=?')
    .get(OWNER, SHARED, seq);
  assert.ok(row, `chain link ${seq}`);
  return row.chain_hash;
};
async function commitFact(db, request_id, fact_id, content) {
  const p = await proposeFact(db, client, put(request_id, fact_id, content));
  await approveProposal(db, owner, { collection: SHARED, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, client, { collection: SHARED, proposal_id: p.proposal_id }, 'put');
}
async function signReceipt(db, request_id, key, signed_at_ms = 1000) {
  return await attachReceiptAttestation(db, {
    owner_id: OWNER, collection_id: SHARED, request_id, key_id: key.key_id,
    private_jwk: key.private_jwk, signed_at_ms
  });
}
async function register(db, key, label) {
  await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label }, 100);
}
function unsignedRevocation({ revoked, revokedFingerprint, signer, signerFingerprint, cutoff_seq, cutoff_hash, revoked_at_ms = 5000 }) {
  return {
    kind: SIGNED_REVOCATION_KIND, v: SIGNED_REVOCATION_VERSION, alg: SIGNED_REVOCATION_ALG,
    owner_id: OWNER, collection_id: SHARED, revoked_key_id: revoked.key_id,
    revoked_key_fingerprint: revokedFingerprint, cutoff_seq, cutoff_hash, revoked_at_ms,
    signer_key_id: signer.key_id, signer_key_fingerprint: signerFingerprint
  };
}
const thresholdRow = (db, keyId) => db.raw.prepare(`SELECT owner_id,key_id,collection_id,cutoff_seq,cutoff_hash
  FROM memory_attestation_revocation_thresholds WHERE owner_id=? AND collection_id=? AND key_id=?`).get(OWNER, SHARED, keyId);
const tableExists = (db, name) => db.raw.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);
const auditCount = db => db.raw.prepare('SELECT COUNT(*) AS n FROM memory_signed_revocation_import_audit').get().n;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const tempFixture = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'signed-revocation-resilience-'));
  const opened = [];
  t.after(async () => {
    for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
    await rm(dir, { recursive: true, force: true });
  });
  const open = async name => {
    const db = await openLocalDb(join(dir, name));
    opened.push(db);
    return db;
  };
  return { dir, open };
};
async function prepareScenario(db) {
  const revoked = await generateOwnerKeyPair(), signer = await generateOwnerKeyPair();
  const revokedFp = await publicKeyFingerprint(revoked.public_jwk);
  const signerFp = await publicKeyFingerprint(signer.public_jwk);
  await register(db, revoked, 'fictional revoked key');
  await register(db, signer, 'fictional authorized revoker');
  await commitFact(db, 'scenario-1', 'scenario.fact-a', 'Fictional scenario A.');
  await signReceipt(db, 'scenario-1', revoked, 1000);
  await commitFact(db, 'scenario-2', 'scenario.fact-b', 'Fictional scenario B.');
  await signReceipt(db, 'scenario-2', signer, 1100);
  await revokeOwnerKey(db, owner, { key_id: revoked.key_id }, 5000);
  const declaration = await signSignedRevocation(unsignedRevocation({
    revoked, revokedFingerprint: revokedFp, signer, signerFingerprint: signerFp,
    cutoff_seq: 1, cutoff_hash: chainHash(db, 1), revoked_at_ms: 5000
  }), signer.private_jwk);
  return { revoked, signer, revokedFp, signerFp, declaration };
}
const trustFor = fingerprint => async () => ({ anchors: [fingerprint], authorized_revokers: [fingerprint] });

const CRASH_CHILD_SCRIPT = `
import { readFileSync } from 'node:fs';
const { openLocalDb } = await import(${JSON.stringify(DB_MODULE_URL)});
const { applySignedRevocationImport } = await import(${JSON.stringify(IMPORT_MODULE_URL)});
const input = JSON.parse(readFileSync(process.env.SIGNED_REVOCATION_RESILIENCE_INPUT, 'utf8'));
const db = await openLocalDb(input.dbPath);
const crash = () => process.exit(42);
db.raw.function('test_r4_crash_after_update', crash);
db.raw.function('test_r4_crash_after_audit', crash);
db.raw.exec(input.crashMode === 'after_update'
  ? 'CREATE TRIGGER test_r4_crash_trigger AFTER UPDATE ON memory_attestation_revocation_thresholds BEGIN SELECT test_r4_crash_after_update(); END'
  : 'CREATE TRIGGER test_r4_crash_trigger AFTER INSERT ON memory_signed_revocation_import_audit BEGIN SELECT test_r4_crash_after_audit(); END');
const result = await applySignedRevocationImport(db, input.owner, input.declaration, {
  now: 6000,
  trustProvider: async () => ({ anchors: [input.signerFp], authorized_revokers: [input.signerFp] })
});
console.log(JSON.stringify({ completed: true, persisted: result.persisted }));
`;

async function crashRecoveryCase(t, crashMode) {
  const { dir, open } = await tempFixture(t);
  const dbPath = join(dir, 'crash.db');
  const initial = await open('crash.db');
  const { revoked, signer, signerFp, declaration } = await prepareScenario(initial);
  const tip1 = chainHash(initial, 1);
  const before = { ...thresholdRow(initial, revoked.key_id) };
  assert.deepEqual({ seq: before.cutoff_seq, hash: before.cutoff_hash }, { seq: 2, hash: chainHash(initial, 2) });
  const expectedDigest = await signedRevocationDigest(declaration);
  if (crashMode === 'after_audit') {
    initial.raw.exec(`CREATE TABLE memory_signed_revocation_import_audit (
      declaration_digest TEXT PRIMARY KEY CHECK(length(declaration_digest)=64),
      owner_id TEXT NOT NULL, collection_id TEXT NOT NULL, revoked_key_id TEXT NOT NULL,
      signer_key_id TEXT NOT NULL, cutoff_seq INTEGER NOT NULL, cutoff_hash TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    )`);
  }
  initial.close();

  const inputPath = join(dir, 'child-input.json');
  await writeFile(inputPath, JSON.stringify({
    dbPath, crashMode, declaration, owner, signerFp
  }), { mode: 0o600 });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', CRASH_CHILD_SCRIPT], {
    env: { ...process.env, SIGNED_REVOCATION_RESILIENCE_INPUT: inputPath }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* only our own child process */ }
    }
  });
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.signal, null, `child must exit via its test hook: ${stderr}`);
  assert.equal(exit.code, 42, `expected test-hook exit 42, got ${exit.code}; stdout=${stdout} stderr=${stderr}`);

  let reopened = await open('crash.db');
  assert.equal(reopened.raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.ok(reopened.raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='test_r4_crash_trigger'").get(),
    'the child committed only its crash-hook trigger before being terminated');
  assert.deepEqual({ ...thresholdRow(reopened, revoked.key_id) }, before, 'no partial cutoff after crash');
  if (crashMode === 'after_update') {
    assert.equal(tableExists(reopened, 'memory_signed_revocation_import_audit'), undefined,
      'crash after UPDATE leaves no lazy audit table');
  } else {
    assert.ok(tableExists(reopened, 'memory_signed_revocation_import_audit'));
    assert.equal(auditCount(reopened), 0, 'crash after audit INSERT before COMMIT leaves no partial audit row');
  }
  assert.equal((await verifyCollectionChain(reopened, OWNER, SHARED)).status, 'verified');
  reopened.raw.exec('DROP TRIGGER test_r4_crash_trigger');

  const provider = trustFor(signerFp);
  const retried = await applySignedRevocationImport(reopened, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(retried.ok, true);
  assert.equal(retried.applied, true);
  assert.equal(retried.persisted, true);
  assert.equal(reopened.raw.isTransaction, false);
  assert.deepEqual({ ...thresholdRow(reopened, revoked.key_id) }, {
    owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: 1, cutoff_hash: tip1
  });
  assert.deepEqual({ ...reopened.raw.prepare('SELECT * FROM memory_signed_revocation_import_audit').get() }, {
    declaration_digest: expectedDigest, owner_id: OWNER, collection_id: SHARED,
    revoked_key_id: revoked.key_id, signer_key_id: signer.key_id,
    cutoff_seq: 1, cutoff_hash: tip1, applied_at_ms: 6000
  });
  assert.equal((await verifyCollectionChain(reopened, OWNER, SHARED)).status, 'verified');
  const replay = await applySignedRevocationImport(reopened, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, false);
  assert.equal(replay.persisted, false);
  assert.equal(replay.idempotent, true);
  assert.equal(auditCount(reopened), 1);
  reopened.close();

  reopened = await open('crash.db');
  assert.deepEqual({ ...thresholdRow(reopened, revoked.key_id) }, {
    owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: 1, cutoff_hash: tip1
  });
  assert.equal(auditCount(reopened), 1);
  const replayAfterReopen = await evaluateSignedRevocationImport(reopened, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(replayAfterReopen.ok, true);
  assert.equal(replayAfterReopen.idempotent, true);
  assert.equal(replayAfterReopen.would_update, false);
}

test('R4/R5 crash recovery: simulated child-only abrupt exit leaves no partial cutoff or audit; retry and replay converge', { timeout: 30000 }, async t => {
  await t.test('after UPDATE before audit and commit', { timeout: 15000 }, async t => crashRecoveryCase(t, 'after_update'));
  await t.test('after audit INSERT before commit', { timeout: 15000 }, async t => crashRecoveryCase(t, 'after_audit'));
});

test('R4/R5 concurrency: two barrier-synchronized imports, one atomic winner, fail-closed loser and idempotent replay', { timeout: 15000 }, async t => {
  const { open } = await tempFixture(t);
  const setup = await open('concurrent.db');
  const { revoked, signerFp, declaration } = await prepareScenario(setup);
  const before = thresholdRow(setup, revoked.key_id);
  setup.close();
  const dbA = await open('concurrent.db');
  const dbB = await open('concurrent.db');
  const probe = await open('concurrent.db');
  probe.raw.exec('PRAGMA busy_timeout=0');

  const gate = deferred(), entered = deferred();
  let waiting = 0;
  const provider = () => {
    let calls = 0;
    return async () => {
      calls++;
      if (calls === 2) {
        waiting++;
        if (waiting === 2) entered.resolve();
        await gate.promise;
      }
      return { anchors: [signerFp], authorized_revokers: [signerFp] };
    };
  };
  const first = applySignedRevocationImport(dbA, owner, declaration, { now: 6000, trustProvider: provider() });
  const second = applySignedRevocationImport(dbB, owner, declaration, { now: 6000, trustProvider: provider() });
  await entered.promise;
  assert.equal(dbA.raw.isTransaction, false);
  assert.equal(dbB.raw.isTransaction, false);
  probe.raw.exec('BEGIN IMMEDIATE; ROLLBACK');
  assert.deepEqual({ ...thresholdRow(probe, revoked.key_id) }, { ...before });
  gate.resolve();
  const settled = await Promise.allSettled([first, second]);
  const won = settled.filter(result => result.status === 'fulfilled');
  const lost = settled.filter(result => result.status === 'rejected');
  assert.equal(won.length, 1, JSON.stringify(settled.map(result => result.status === 'fulfilled'
    ? { status: 'fulfilled', persisted: result.value.persisted } : { status: 'rejected', code: result.reason?.code })));
  assert.equal(lost.length, 1);
  assert.equal(won[0].value.persisted, true);
  assert.equal(lost[0].reason.code, 'SIGNED_REVOCATION_STATE_CHANGED');
  assert.equal(dbA.raw.isTransaction, false);
  assert.equal(dbB.raw.isTransaction, false);

  const tip1 = chainHash(dbA, 1);
  const tip2 = chainHash(dbA, 2);
  assert.deepEqual({ ...thresholdRow(dbA, revoked.key_id) }, {
    owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: 1, cutoff_hash: tip1
  });
  assert.equal(auditCount(dbA), 1);
  assert.equal((await verifyCollectionChain(dbA, OWNER, SHARED)).status, 'verified');
  const providerAfter = trustFor(signerFp);
  for (const connection of [dbA, dbB]) {
    const replay = await applySignedRevocationImport(connection, owner, declaration, { now: 6000, trustProvider: providerAfter });
    assert.equal(replay.ok, true);
    assert.equal(replay.applied, false);
    assert.equal(replay.persisted, false);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.would_update, false);
    assert.equal(auditCount(connection), 1);
    assert.deepEqual({ ...thresholdRow(connection, revoked.key_id) }, {
      owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: 1, cutoff_hash: tip1
    });
  }
  assert.notEqual(tip1, tip2);
});

test('R4/R5 historical volume: 1000 synthetic signed revisions still tighten atomically and verify', { timeout: 120000 }, async t => {
  const { open } = await tempFixture(t);
  const db = await open('history-volume.db');
  const revoked = await generateOwnerKeyPair(), signer = await generateOwnerKeyPair();
  const revokedFp = await publicKeyFingerprint(revoked.public_jwk);
  const signerFp = await publicKeyFingerprint(signer.public_jwk);
  await register(db, revoked, 'fictional revoked key');
  await register(db, signer, 'fictional authorized revoker');
  const HISTORY = 1000, CUTOFF = 900;
  for (let version = 0; version < HISTORY; version++) {
    const request_id = `volume-request-${version}`;
    const fact_id = 'volume.fact';
    const p = await proposeFact(db, client, put(request_id, fact_id, `Fictional historical revision ${version}.`, version));
    await approveProposal(db, owner, { collection: SHARED, proposal_id: p.proposal_id, expected_digest: p.digest });
    await commitProposal(db, client, { collection: SHARED, proposal_id: p.proposal_id }, 'put');
    const key = version < CUTOFF ? revoked : signer;
    await signReceipt(db, request_id, key, 1000 + version);
  }
  const cutoffHash = chainHash(db, CUTOFF);
  const tipHash = chainHash(db, HISTORY);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_receipts WHERE owner_id=? AND collection_id=?').get(OWNER, SHARED).n, HISTORY);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=?').get(OWNER, SHARED).n, HISTORY);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=?').get(OWNER, SHARED, 'volume.fact').n, HISTORY);
  await revokeOwnerKey(db, owner, { key_id: revoked.key_id }, 5000);
  assert.deepEqual({ ...thresholdRow(db, revoked.key_id) }, {
    owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: HISTORY, cutoff_hash: tipHash
  });
  const declaration = await signSignedRevocation(unsignedRevocation({
    revoked, revokedFingerprint: revokedFp, signer, signerFingerprint: signerFp,
    cutoff_seq: CUTOFF, cutoff_hash: cutoffHash, revoked_at_ms: 5000
  }), signer.private_jwk);
  const expectedDigest = await signedRevocationDigest(declaration);
  const provider = trustFor(signerFp);
  const evaluated = await evaluateSignedRevocationImport(db, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(evaluated.ok, true);
  assert.equal(evaluated.would_update, true);
  assert.equal(evaluated.effective.cutoff_source, 'declaration');
  const applied = await applySignedRevocationImport(db, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(applied.ok, true);
  assert.equal(applied.persisted, true);
  assert.equal(db.raw.isTransaction, false);
  assert.deepEqual({ ...thresholdRow(db, revoked.key_id) }, {
    owner_id: OWNER, key_id: revoked.key_id, collection_id: SHARED, cutoff_seq: CUTOFF, cutoff_hash: cutoffHash
  });
  assert.deepEqual({ ...db.raw.prepare('SELECT * FROM memory_signed_revocation_import_audit').get() }, {
    declaration_digest: expectedDigest, owner_id: OWNER, collection_id: SHARED,
    revoked_key_id: revoked.key_id, signer_key_id: signer.key_id,
    cutoff_seq: CUTOFF, cutoff_hash: cutoffHash, applied_at_ms: 6000
  });
  assert.equal((await verifyCollectionChain(db, OWNER, SHARED)).status, 'verified');
  const replay = await applySignedRevocationImport(db, owner, declaration, { now: 6000, trustProvider: provider });
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, false);
  assert.equal(replay.idempotent, true);
  assert.equal(auditCount(db), 1);
});

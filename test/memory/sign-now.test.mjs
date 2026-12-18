/** 0.9.2 lot D: single-receipt local "Sign now", PTY/CLI, concurrency, replay, grants, chain/replica and late_attestation. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb, LOCAL_OWNER } from '../../local/db.mjs';
import { ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { createLocalKey, revokeLocalKey } from '../../local/keys.mjs';
import {
  buildSignNowPlan, resolveSignNowSigner, formatSignNowPreview, assertSignNowConfirmation, commitSignNow,
  LATE_ATTESTATION_THRESHOLD_MS
} from '../../local/sign-now.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { attachReceiptAttestation, verifyFactAttestation, verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { exportSignedDelta, applySignedDelta } from '../../src/memory/sync.mjs';
import { createLocalContext, handleLine } from '../../local/runtime.mjs';
import { registerExternalSignerKey } from '../../local/external-signer.mjs';
import { generateOwnerKeyPair } from '../../src/memory/attestation.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const SECRET = 'fictional-sign-now-secret-7a2c';
const ENV_WRONG = 'fictional-env-passphrase-ignored-0b1e';
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();
const owner = ownerPrincipal({ collections: ['shared'] });
const writer = assistantPrincipal({ client: 'sign-now-fixture', collections: ['shared'] });
let dir;
const activeDrivers = new Set();
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'sign-now-')); });
afterEach(async () => { for (const d of activeDrivers) d.stop(); activeDrivers.clear(); await rm(dir, { recursive: true, force: true }); });

const cleanEnv = (extra = {}) => {
  const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), ...extra };
  delete env.SHARED_MEMORY_DB; delete env.SHARED_MEMORY_KEYS_DIR; delete env.SHARED_MEMORY_ATTESTATION;
  if (!('SHARED_MEMORY_KEY_PASSPHRASE' in extra)) delete env.SHARED_MEMORY_KEY_PASSPHRASE;
  for (const key of Object.keys(extra)) if (extra[key] === undefined) delete env[key];
  return env;
};
const lastJson = text => {
  const lines = String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{'));
  assert.ok(lines.length, `no JSON object in output: ${JSON.stringify(text)}`);
  return JSON.parse(lines.at(-1));
};
async function insertPut(db, id, content, extra = {}) {
  return await setFactDirect(db, { collection: 'shared', fact_id: id, content, source: 'fictional sign-now source', ...extra }, owner);
}
async function receiptOf(db, factId, version = 1) {
  const row = await db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?').bind(LOCAL_OWNER, 'shared', factId, version).first();
  assert.ok(row, `receipt ${factId} v${version}`);
  return row;
}
async function insertDelete(db, factId, expectedVersion) {
  const p = await proposeFact(db, writer, { collection: 'shared', request_id: `del-${factId}-${expectedVersion + 1}`, fact_id: factId, operation: 'delete', expected_version: expectedVersion });
  await approveProposal(db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, writer, { collection: 'shared', proposal_id: p.proposal_id }, 'delete');
  return await receiptOf(db, factId, expectedVersion + 1);
}
async function dbSnapshot(db) {
  const tables = ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts', 'memory_index_jobs', 'memory_purges'];
  const out = {};
  for (const table of tables) out[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
  return JSON.stringify(out);
}
const counts = async db => ({
  facts: (await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n,
  versions: (await db.prepare('SELECT COUNT(*) AS n FROM memory_versions').first()).n,
  proposals: (await db.prepare('SELECT COUNT(*) AS n FROM memory_proposals').first()).n,
  approvals: (await db.prepare('SELECT COUNT(*) AS n FROM memory_approvals').first()).n,
  receipts: (await db.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n,
  attestations: (await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n
});

const PTY_DRIVER = String.raw`
import json, os, pty, re, select, subprocess, sys, time
needs_pass = os.environ.pop('PTY_NEEDS_PASS', '1') == '1'
secret = os.environ.pop('PTY_SECRET', '')
master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def pump(timeout):
    global out
    r, _, _ = select.select([master], [], [], timeout)
    if not r: return False
    try: chunk = os.read(master, 4096)
    except OSError: return False
    if not chunk: return False
    out += chunk
    return True
def wait_for(pattern, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if re.search(pattern, out): return True
        if proc.poll() is not None:
            while pump(0.02): pass
            return bool(re.search(pattern, out))
        pump(0.1)
    return bool(re.search(pattern, out))
if needs_pass:
    if wait_for(rb'Key passphrase', 20):
        os.write(master, secret.encode() + b'\r')
confirm = wait_for(rb'Type the full digest', 20)
if confirm:
    print(json.dumps({'stage': 'confirm', 'output': out.decode('utf8', 'replace')}), flush=True)
    line = sys.stdin.readline()
    if line is None: line = ''
    line = line.rstrip('\r\n')
    if line == '__cancel__':
        os.write(master, b'\x03')
    else:
        os.write(master, line.encode() + b'\r')
end = time.time() + 30
while time.time() < end and proc.poll() is None:
    pump(0.05)
if proc.poll() is None:
    proc.kill(); status = 'timeout'
else:
    status = proc.poll()
while pump(0.02): pass
print(json.dumps({'stage': 'final', 'status': status, 'output': out.decode('utf8', 'replace')}), flush=True)
`;

function startDriver(args, { env = {}, secret = '', needsPass = true } = {}) {
  const child = spawn('python3', ['-c', PTY_DRIVER, ...args], {
    cwd: dir, env: cleanEnv({ ...env, PTY_NEEDS_PASS: needsPass ? '1' : '0', PTY_SECRET: secret }), stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '', stderr = '';
  const lines = [], waiters = [];
  const deliver = () => { for (let at; (at = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); lines.push(JSON.parse(line)); } while (waiters.length && lines.length) waiters.shift()(lines.shift()); };
  const done = new Promise(resolve => child.on('close', resolve));
  child.stdout.on('data', chunk => { buffer += chunk; deliver(); });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const next = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PTY driver timed out; stderr=${stderr}`)), 40000);
    waiters.push(value => { clearTimeout(timer); resolve(value); });
    done.then(() => { if (lines.length) return; clearTimeout(timer); reject(new Error(`PTY driver exited without a line; stderr=${stderr}`)); });
  });
  const driver = {
    first: () => next(),
    final: () => next(),
    send: line => child.stdin.write(line + '\n'),
    stop: () => { try { child.kill('SIGKILL'); } catch { /* done */ } }
  };
  activeDrivers.add(driver);
  done.then(() => activeDrivers.delete(driver));
  return driver;
}
const cli = (dbPath, keysDir, ...args) => [process.execPath, '--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, '--collection', 'shared', 'sign-now', ...args];

test('PTY Sign now: shows full sanitized content/provenance/links/witnesses/digest, requires full digest, signs one receipt only, replay is idempotent', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  let db = await openLocalDb(dbPath);
  await insertPut(db, 'target.fact', 'Fictional target for witness.');
  const content = 'Fictional full content line one.\nLine two with <tag> and accents: caffè — fine.';
  await insertPut(db, 'sign.positive', content, {
    links: [{ target_id: 'target.fact', type: 'depends_on' }],
    witnesses: [{ kind: 'fact_version', fact_id: 'target.fact', version: 1 }]
  });
  const receipt = await receiptOf(db, 'sign.positive', 1);
  const key = await createLocalKey(db, { keysDir, label: 'fictional sign now key', passphrase: SECRET });
  const before = await counts(db);
  const beforeData = await dbSnapshot(db);
  db.close();
  assert.ok(beforeData.length > 0);

  const args = cli(dbPath, keysDir, '--request-id', receipt.request_id);
  // The wrong env passphrase is ignored without --allow-env-passphrase; only the TTY prompt unlocks.
  const driver = startDriver(args, { secret: SECRET, needsPass: true, env: { SHARED_MEMORY_KEY_PASSPHRASE: ENV_WRONG } });
  const stage = await driver.first();
  assert.equal(stage.stage, 'confirm', stage.output);
  const preview = stage.output;
  assert.match(preview, /SIGN NOW/);
  assert.match(preview, /Owner: local-owner/);
  assert.match(preview, /Collection: shared/);
  assert.match(preview, /Fact: sign\.positive/);
  assert.match(preview, /Version: v1 \(expected_version 0\)/);
  assert.ok(preview.includes(receipt.request_id), 'request id shown');
  assert.ok(preview.includes(receipt.proposal_id), 'proposal id shown');
  assert.ok(preview.includes(receipt.approval_id), 'approval id shown');
  assert.ok(preview.includes(receipt.digest), 'full digest shown');
  assert.ok(preview.includes(content.split('\n')[0]), 'first content line shown');
  assert.ok(preview.includes(content.split('\n')[1]), 'second content line shown complete, not truncated');
  assert.match(preview, /Source: fictional sign-now source/);
  assert.match(preview, /depends_on -> target\.fact/);
  assert.match(preview, /fact_version.*fact_id="target\.fact".*version=1/);
  assert.match(preview, /Attestation semantics \(today\):.*not a new approval/);
  assert.match(preview, /late_attestation/);
  assert.match(preview, /does not create a new version or receipt/);
  assert.equal(preview.includes(SECRET), false, 'passphrase never echoed');
  assert.equal(preview.includes(ENV_WRONG), false, 'env passphrase never printed');
  driver.send(receipt.digest);
  const final = await driver.final();
  assert.equal(final.status, 0, final.output);
  assert.equal(final.output.includes(SECRET), false);
  const result = lastJson(final.output);
  assert.equal(result.status, 'attested');
  assert.equal(result.fact_id, 'sign.positive');
  assert.equal(result.version, 1);
  assert.equal(result.key_id, key.key_id);
  assert.equal(result.seq, 1);
  assert.equal(result.late_attestation, false);
  assert.equal(result.new_version_created, false);
  assert.equal(result.new_receipt_created, false);

  db = await openLocalDb(dbPath);
  try {
    const after = await counts(db);
    assert.deepEqual({ ...after, attestations: before.attestations }, before, 'only a receipt attestation was added');
    assert.equal(after.attestations, before.attestations + 1);
    assert.equal(await dbSnapshot(db), beforeData, 'facts, versions, proposals, approvals, receipts, jobs and purges are unchanged');
    const verified = await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'sign.positive', 1);
    assert.equal(verified.status, 'verified');
    assert.equal(verified.late_attestation, false);
    const chain = await verifyCollectionChain(db, LOCAL_OWNER, 'shared');
    assert.equal(chain.status, 'partial');
    assert.equal(chain.unsigned_count, 1, 'the unrelated unsigned target fact remains unsigned and reported');
    assert.equal(chain.verified_count, 1);
    const context = createLocalContext(db, { client: 'sign-now-read', collections: ['shared'] });
    const read = JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'sign.positive' } } }), context)).result.structuredContent;
    assert.equal(read.trust.signature.status, 'verified');
    assert.equal(read.trust.signature.late_attestation, false);
    assert.equal(read.attestation.late_attestation, false);
  } finally { db.close(); }

  // Replay: no prompt, no new signature/seq, deterministic already_attested result.
  const replay = startDriver(args, { needsPass: false });
  const replayFinal = await replay.first();
  assert.equal(replayFinal.stage, 'final', replayFinal.output);
  assert.equal(replayFinal.status, 0, replayFinal.output);
  const replayResult = lastJson(replayFinal.output);
  assert.equal(replayResult.status, 'already_attested');
  assert.equal(replayResult.seq, result.seq);
  assert.equal(replayResult.signed_at_ms, result.signed_at_ms);
  db = await openLocalDb(dbPath);
  try { assert.equal((await counts(db)).attestations, before.attestations + 1, 'replay did not add another attestation'); }
  finally { db.close(); }
});

test('PTY Sign now negatives: wrong digest, cancel, missing key, external key, no TTY and forbidden env flag never sign', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  let db = await openLocalDb(dbPath);
  await insertPut(db, 'sign.negative', 'Fictional negative subject.');
  const receipt = await receiptOf(db, 'sign.negative', 1);
  let key = await createLocalKey(db, { keysDir, label: 'fictional negative key', passphrase: SECRET });
  const beforeData = await dbSnapshot(db);
  db.close();

  const args = cli(dbPath, keysDir, receipt.request_id); // positional request id also works
  const wrong = startDriver(args, { secret: SECRET, needsPass: true });
  const wrongStage = await wrong.first();
  assert.equal(wrongStage.stage, 'confirm', wrongStage.output);
  wrong.send('0'.repeat(64));
  const wrongFinal = await wrong.final();
  assert.notEqual(wrongFinal.status, 0);
  assert.match(wrongFinal.output, /SIGN_NOW_CONFIRMATION_MISMATCH/);
  assert.equal(wrongFinal.output.includes(SECRET), false);
  db = await openLocalDb(dbPath);
  try {
    assert.equal((await counts(db)).attestations, 0);
    assert.equal(await dbSnapshot(db), beforeData);
  } finally { db.close(); }

  const cancel = startDriver(args, { secret: SECRET, needsPass: true });
  assert.equal((await cancel.first()).stage, 'confirm');
  cancel.send('__cancel__');
  const cancelFinal = await cancel.final();
  assert.notEqual(cancelFinal.status, 0);
  db = await openLocalDb(dbPath);
  try { assert.equal((await counts(db)).attestations, 0); } finally { db.close(); }

  // Forbidden environment passphrase flag and non-TTY refusal happen before any prompt/write.
  const forbiddenEnv = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, '--collection', 'shared', '--allow-env-passphrase', 'sign-now', receipt.request_id], {
    encoding: 'utf8', env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: SECRET })
  });
  assert.equal(forbiddenEnv.status, 2);
  assert.match(forbiddenEnv.stderr, /never accepts an environment passphrase/);
  assert.equal(forbiddenEnv.stdout, '');
  const noTty = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, '--collection', 'shared', 'sign-now', receipt.request_id], {
    encoding: 'utf8', env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: SECRET })
  });
  assert.equal(noTty.status, 2);
  assert.match(noTty.stderr, /interactive terminal/i);
  const unsigned = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, '--collection', 'shared', 'sign-now', '--unsigned', receipt.request_id], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(unsigned.status, 2);
  db = await openLocalDb(dbPath);
  try { assert.equal((await counts(db)).attestations, 0); } finally { db.close(); }

  // External/hardware signer descriptor is refused by Sign now; no fallback to hardware.
  const extDir = join(dir, 'external-keys');
  db = await openLocalDb(dbPath);
  try {
    const pair = await generateOwnerKeyPair();
    await registerExternalSignerKey(db, { keysDir: extDir, key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional external', command: '/usr/bin/false' });
  } finally { db.close(); }
  const external = startDriver(cli(dbPath, extDir, receipt.request_id), { needsPass: false });
  const externalFinal = await external.first();
  assert.equal(externalFinal.stage, 'final', externalFinal.output);
  assert.notEqual(externalFinal.status, 0);
  assert.match(externalFinal.output, /SIGN_NOW_FILE_KEY_REQUIRED/);
  db = await openLocalDb(dbPath);
  try { assert.equal((await counts(db)).attestations, 0); } finally { db.close(); }

  // Missing local file key is refused, never unsigned/auto.
  const missing = startDriver(cli(dbPath, join(dir, 'no-keys'), receipt.request_id), { needsPass: false });
  const missingFinal = await missing.first();
  assert.equal(missingFinal.stage, 'final', missingFinal.output);
  assert.notEqual(missingFinal.status, 0);
  assert.match(missingFinal.output, /SIGN_NOW_LOCAL_KEY_REQUIRED/);
  assert.ok(key.key_id);
});

test('concurrency: two concurrent PTY Sign now processes produce exactly one attestation; loser is idempotent already_attested', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  let db = await openLocalDb(dbPath);
  await insertPut(db, 'sign.race', 'Fictional concurrent subject.');
  const receipt = await receiptOf(db, 'sign.race', 1);
  await createLocalKey(db, { keysDir, label: 'fictional concurrent key', passphrase: SECRET });
  const beforeData = await dbSnapshot(db);
  db.close();
  const args = cli(dbPath, keysDir, '--fact', 'sign.race', '--version', '1');
  const a = startDriver(args, { secret: SECRET, needsPass: true });
  const b = startDriver(args, { secret: SECRET, needsPass: true });
  const [aStage, bStage] = await Promise.all([a.first(), b.first()]);
  assert.equal(aStage.stage, 'confirm', aStage.output);
  assert.equal(bStage.stage, 'confirm', bStage.output);
  assert.ok(aStage.output.includes(receipt.digest));
  assert.ok(bStage.output.includes(receipt.digest));
  a.send(receipt.digest);
  b.send(receipt.digest);
  const [aFinal, bFinal] = await Promise.all([a.final(), b.final()]);
  assert.equal(aFinal.status, 0, aFinal.output);
  assert.equal(bFinal.status, 0, bFinal.output);
  const results = [lastJson(aFinal.output), lastJson(bFinal.output)];
  assert.deepEqual(results.map(r => r.status).sort(), ['already_attested', 'attested']);
  assert.equal(new Set(results.map(r => r.seq)).size, 1);
  assert.equal(new Set(results.map(r => r.signed_at_ms)).size, 1);
  db = await openLocalDb(dbPath);
  try {
    assert.equal((await counts(db)).attestations, 1, 'exactly one attestation row');
    assert.equal(await dbSnapshot(db), beforeData, 'no new version, receipt, proposal or approval');
    assert.equal((await verifyCollectionChain(db, LOCAL_OWNER, 'shared')).status, 'verified');
    const row = await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE seq=1').first();
    assert.equal(row.n, 1);
  } finally { db.close(); }
});

test('race after await: tampering or key revocation while the PTY waits for confirmation fails closed without a signature', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  let db = await openLocalDb(dbPath);
  await insertPut(db, 'sign.tamper', 'Fictional tamper subject.');
  await insertPut(db, 'sign.revoke', 'Fictional revoke subject.');
  const rTamper = await receiptOf(db, 'sign.tamper', 1);
  const rRevoke = await receiptOf(db, 'sign.revoke', 1);
  const key = await createLocalKey(db, { keysDir, label: 'fictional race key', passphrase: SECRET });
  db.close();

  const tamperDriver = startDriver(cli(dbPath, keysDir, rTamper.request_id), { secret: SECRET, needsPass: true });
  const tamperStage = await tamperDriver.first();
  assert.equal(tamperStage.stage, 'confirm', tamperStage.output);
  const mut = await openLocalDb(dbPath);
  try {
    const row = await mut.prepare('SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1').bind(LOCAL_OWNER, 'shared', 'sign.tamper').first();
    const changed = { ...JSON.parse(row.payload_json), content: 'Fictional tampered after preview.' };
    await mut.prepare('UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1').bind(JSON.stringify(changed), LOCAL_OWNER, 'shared', 'sign.tamper').run();
  } finally { mut.close(); }
  tamperDriver.send(rTamper.digest);
  const tamperFinal = await tamperDriver.final();
  assert.notEqual(tamperFinal.status, 0);
  assert.match(tamperFinal.output, /SIGN_NOW_INCOHERENT|SIGN_NOW_DIGEST_MISMATCH/);
  db = await openLocalDb(dbPath);
  try { assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?").bind(rTamper.request_id).first()).n, 0); } finally { db.close(); }

  const revokeDriver = startDriver(cli(dbPath, keysDir, rRevoke.request_id), { secret: SECRET, needsPass: true });
  const revokeStage = await revokeDriver.first();
  assert.equal(revokeStage.stage, 'confirm', revokeStage.output);
  const mut2 = await openLocalDb(dbPath);
  try { await revokeLocalKey(mut2, { keysDir, keyId: key.key_id, principal: owner }); } finally { mut2.close(); }
  revokeDriver.send(rRevoke.digest);
  const revokeFinal = await revokeDriver.final();
  assert.notEqual(revokeFinal.status, 0);
  assert.match(revokeFinal.output, /KEY_REVOKED/);
  db = await openLocalDb(dbPath);
  try { assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?").bind(rRevoke.request_id).first()).n, 0); } finally { db.close(); }
});

test('chain/replica compatibility: late signatures that would reorder versions fail conservatively; ordered historical versions sync to a fresh replica', async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const db = await openLocalDb(dbPath);
  try {
    await insertPut(db, 'order.fact', 'Fictional v1.');
    await insertPut(db, 'order.fact', 'Fictional v2.');
    await insertPut(db, 'order.fact', 'Fictional v3.');
    const r1 = await receiptOf(db, 'order.fact', 1), r2 = await receiptOf(db, 'order.fact', 2), r3 = await receiptOf(db, 'order.fact', 3);
    await createLocalKey(db, { keysDir, label: 'fictional order key', passphrase: SECRET });
    const signer = await resolveSignNowSigner(db, { keysDir, owner: LOCAL_OWNER, promptPassphrase: async () => SECRET });
    const sign = async (request_id, now) => {
      const plan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id });
      return await commitSignNow(db, { principal: owner, selector: { collection: 'shared', request_id }, expectedSnapshot: plan.snapshot, expectedDigest: plan.digest, signer, ...(now && { now }) });
    };
    // v2 and v3 without v1 cannot be signed: a fresh replica cannot apply them without version 1.
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: r2.request_id }), error => error.code === 'SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
    await assert.rejects(sign(r2.request_id), error => error.code === 'SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
    // v1 is signable (later versions are unsigned) and then the rest in increasing version order.
    const s1 = await sign(r1.request_id);
    assert.equal(s1.seq, 1);
    const s2 = await sign(r2.request_id);
    assert.equal(s2.seq, 2);
    const s3 = await sign(r3.request_id);
    assert.equal(s3.seq, 3);
    assert.equal((await verifyCollectionChain(db, LOCAL_OWNER, 'shared')).status, 'verified');
    const bundle = await exportSignedDelta(db, owner, { collection: 'shared' });
    assert.deepEqual(bundle.entries.map(e => [e.seq, e.receipt.version]), [[1, 1], [2, 2], [3, 3]]);
    const replicaPath = join(dir, 'replica.db');
    const replica = await openLocalDb(replicaPath);
    try {
      const applied = await applySignedDelta(replica, owner, bundle, { trustRegisteredKeysOnly: false });
      assert.equal(applied.applied, 3);
      assert.equal((await verifyCollectionChain(replica, LOCAL_OWNER, 'shared')).status, 'verified');
      const head = await replica.prepare("SELECT f.version,v.payload_json FROM memory_facts f JOIN memory_versions v ON v.fact_id=f.id AND v.version=f.version WHERE f.id='order.fact'").first();
      assert.equal(head.version, 3);
      assert.equal(JSON.parse(head.payload_json).content, 'Fictional v3.');
    } finally { replica.close(); }
  } finally { db.close(); }

  // Later already-attested version blocks signing an older unsigned one.
  const db2 = await openLocalDb(join(dir, 'order2.db'));
  try {
    const keys2 = join(dir, 'keys2');
    await insertPut(db2, 'later.fact', 'Fictional v1 unsigned.');
    await insertPut(db2, 'later.fact', 'Fictional v2 unsig first.');
    const r1 = await receiptOf(db2, 'later.fact', 1), r2 = await receiptOf(db2, 'later.fact', 2);
    const key = await createLocalKey(db2, { keysDir: keys2, label: 'fictional order2 key', passphrase: SECRET });
    // Attach v2 directly (externally/legacy out of order) to build a fixture.
    const signer = await resolveSignNowSigner(db2, { keysDir: keys2, owner: LOCAL_OWNER, promptPassphrase: async () => SECRET });
    const krow2 = await db2.prepare('SELECT created_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(LOCAL_OWNER, key.key_id).first();
    await attachReceiptAttestation(db2, { owner_id: LOCAL_OWNER, collection_id: 'shared', request_id: r2.request_id, key_id: signer.key_id, signer: signer.sign, signed_at_ms: Math.max(r2.committed_at_ms, krow2.created_at_ms) });
    await assert.rejects(buildSignNowPlan(db2, owner, { collection: 'shared', request_id: r1.request_id }), error => error.code === 'SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
  } finally { db2.close(); }

  // Existing out-of-order prior attestations also fail conservatively for the next version.
  const db3 = await openLocalDb(join(dir, 'order3.db'));
  try {
    const keys3 = join(dir, 'keys3');
    await insertPut(db3, 'out.fact', 'Fictional out v1.');
    await insertPut(db3, 'out.fact', 'Fictional out v2.');
    await insertPut(db3, 'out.fact', 'Fictional out v3.');
    const r1 = await receiptOf(db3, 'out.fact', 1), r2 = await receiptOf(db3, 'out.fact', 2), r3 = await receiptOf(db3, 'out.fact', 3);
    const key3 = await createLocalKey(db3, { keysDir: keys3, label: 'fictional out key', passphrase: SECRET });
    const signer3 = await resolveSignNowSigner(db3, { keysDir: keys3, owner: LOCAL_OWNER, promptPassphrase: async () => SECRET });
    const krow3 = await db3.prepare('SELECT created_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(LOCAL_OWNER, key3.key_id).first();
    await attachReceiptAttestation(db3, { owner_id: LOCAL_OWNER, collection_id: 'shared', request_id: r2.request_id, key_id: signer3.key_id, signer: signer3.sign, signed_at_ms: Math.max(r2.committed_at_ms, krow3.created_at_ms) });
    await attachReceiptAttestation(db3, { owner_id: LOCAL_OWNER, collection_id: 'shared', request_id: r1.request_id, key_id: signer3.key_id, signer: signer3.sign, signed_at_ms: Math.max(r1.committed_at_ms, krow3.created_at_ms) });
    await assert.rejects(buildSignNowPlan(db3, owner, { collection: 'shared', request_id: r3.request_id }), error => error.code === 'SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE');
  } finally { db3.close(); }
});

test('module validations: grants, purge, reconstructible/unreconstructible delete, incoherence, timestamps, revocation, existing-invalid', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  const keysDir = join(dir, 'keys');
  try {
    await insertPut(db, 'grant.fact', 'Fictional grant subject.');
    const rg = await receiptOf(db, 'grant.fact', 1);
    // Assistants and principals without a matching approve grant cannot use Sign now.
    await assert.rejects(buildSignNowPlan(db, writer, { collection: 'shared', request_id: rg.request_id }), error => error.code === 'FORBIDDEN');
    const scoped = { owner_id: LOCAL_OWNER, subject: 'grant-owner', grants: { shared: ['memory:approve'] } };
    assert.equal((await buildSignNowPlan(db, scoped, { collection: 'shared', request_id: rg.request_id })).digest, rg.digest);
    await assert.rejects(buildSignNowPlan(db, scoped, { collection: 'other', request_id: rg.request_id }), error => error.code === 'FORBIDDEN');

    // Purge is never signable.
    await insertPut(db, 'purged.fact', 'Fictional purged subject.');
    const rp = await receiptOf(db, 'purged.fact', 1);
    await purgeFact(db, owner, { collection: 'shared', fact_id: 'purged.fact' }, 1234);
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: rp.request_id }), error => error.code === 'SIGN_NOW_PURGED');

    // Reconstructible delete: sign prior version first, then sign the delete with the deleted target content shown.
    await createLocalKey(db, { keysDir, label: 'fictional validation key', passphrase: SECRET });
    const signer = await resolveSignNowSigner(db, { keysDir, owner: LOCAL_OWNER, promptPassphrase: async () => SECRET });
    const sign = async request_id => {
      const plan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id });
      return await commitSignNow(db, { principal: owner, selector: { collection: 'shared', request_id }, expectedSnapshot: plan.snapshot, expectedDigest: plan.digest, signer });
    };
    await insertPut(db, 'del.fact', 'Fictional content to be deleted.', { links: [{ target_id: 'target.fact', type: 'depends_on' }], witnesses: [{ kind: 'fact_version', fact_id: 'target.fact', version: 1 }] });
    const rd1 = await receiptOf(db, 'del.fact', 1);
    const rd2 = await insertDelete(db, 'del.fact', 1);
    await sign(rd1.request_id);
    const deletePlan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id: rd2.request_id });
    assert.equal(deletePlan.receipt.operation, 'delete');
    const deletePreview = formatSignNowPreview(deletePlan);
    assert.match(deletePreview, /Operation: delete/);
    assert.ok(deletePreview.includes('Fictional content to be deleted.'));
    assert.match(deletePreview, /depends_on -> target\.fact/);
    assert.match(deletePreview, /fact_version/);
    const signedDelete = await sign(rd2.request_id);
    assert.equal(signedDelete.status, 'attested');
    assert.equal((await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'del.fact', 2)).status, 'verified');

    // Unreconstructible delete (missing previous version row) is refused without signature.
    await insertPut(db, 'bad.del', 'Fictional bad delete.');
    const bd2 = await insertDelete(db, 'bad.del', 1);
    await db.raw.prepare('DELETE FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1').run(LOCAL_OWNER, 'shared', 'bad.del');
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: bd2.request_id }), error => error.code === 'SIGN_NOW_DELETE_UNRECONSTRUCTIBLE');

    // Incoherent version/proposal and invalid timestamps fail before any signature.
    await insertPut(db, 'incoherent.fact', 'Fictional incoherent subject.');
    const ri = await receiptOf(db, 'incoherent.fact', 1);
    await db.raw.prepare('UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1').run(JSON.stringify({ ...JSON.parse((await db.prepare('SELECT payload_json FROM memory_versions WHERE fact_id=? AND version=1').bind('incoherent.fact').first()).payload_json), content: 'Altered' }), LOCAL_OWNER, 'shared', 'incoherent.fact');
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: ri.request_id }), error => error.code === 'SIGN_NOW_INCOHERENT');
    await insertPut(db, 'badtime.fact', 'Fictional bad time subject.');
    const rt = await receiptOf(db, 'badtime.fact', 1);
    await db.raw.prepare('UPDATE memory_receipts SET committed_at_ms=-1 WHERE owner_id=? AND collection_id=? AND request_id=?').run(LOCAL_OWNER, 'shared', rt.request_id);
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: rt.request_id }), error => error.code === 'SIGN_NOW_TIMESTAMP_INVALID');
    await insertPut(db, 'clock.fact', 'Fictional clock subject.');
    const rc = await receiptOf(db, 'clock.fact', 1);
    const clockPlan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id: rc.request_id });
    await assert.rejects(commitSignNow(db, { principal: owner, selector: { collection: 'shared', request_id: rc.request_id }, expectedSnapshot: clockPlan.snapshot, expectedDigest: clockPlan.digest, signer, now: () => rc.committed_at_ms - 1 }), error => error.code === 'SIGN_NOW_TIMESTAMP_INVALID');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(rc.request_id).first()).n, 0);

    // An existing tampered attestation is not silently replaced or re-signed.
    await insertPut(db, 'existing.invalid', 'Fictional existing invalid subject.');
    const rei = await receiptOf(db, 'existing.invalid', 1);
    await sign(rei.request_id);
    await db.raw.prepare('UPDATE memory_receipt_attestations SET signature_b64=? WHERE owner_id=? AND collection_id=? AND request_id=?').run('A'.repeat(86), LOCAL_OWNER, 'shared', rei.request_id);
    await assert.rejects(buildSignNowPlan(db, owner, { collection: 'shared', request_id: rei.request_id }), error => error.code === 'SIGN_NOW_ALREADY_ATTESTED_INVALID');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(rei.request_id).first()).n, 1);

    // Revocation after preview rejects in commit.
    await insertPut(db, 'revoked.fact', 'Fictional revoked subject.');
    const rr = await receiptOf(db, 'revoked.fact', 1);
    const revPlan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id: rr.request_id });
    const keyRow = await db.prepare('SELECT key_id FROM memory_attestation_keys WHERE owner_id=? AND revoked_at_ms IS NULL').bind(LOCAL_OWNER).first();
    await revokeLocalKey(db, { keysDir, keyId: keyRow.key_id, principal: owner });
    await assert.rejects(commitSignNow(db, { principal: owner, selector: { collection: 'shared', request_id: rr.request_id }, expectedSnapshot: revPlan.snapshot, expectedDigest: revPlan.digest, signer }), error => error.code === 'KEY_REVOKED');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(rr.request_id).first()).n, 0);

    assert.throws(() => assertSignNowConfirmation('0'.repeat(64), rg.digest), error => error.code === 'SIGN_NOW_CONFIRMATION_MISMATCH');
    await assert.rejects(resolveSignNowSigner(db, { keysDir: join(dir, 'empty-keys'), owner: LOCAL_OWNER }), error => error.code === 'SIGN_NOW_LOCAL_KEY_REQUIRED');
  } finally { db.close(); }
});

test('late_attestation: verified signatures >10 minutes after commit are flagged, boundary stays on time, reads expose it as an indicator only', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  const keysDir = join(dir, 'keys');
  try {
    await insertPut(db, 'late.boundary', 'Fictional boundary fact.');
    await insertPut(db, 'late.fact', 'Fictional late fact.');
    await createLocalKey(db, { keysDir, label: 'fictional late key', passphrase: SECRET });
    const signer = await resolveSignNowSigner(db, { keysDir, owner: LOCAL_OWNER, promptPassphrase: async () => SECRET });
    const signAt = async (request_id, offset) => {
      const plan = await buildSignNowPlan(db, owner, { collection: 'shared', request_id });
      return await commitSignNow(db, { principal: owner, selector: { collection: 'shared', request_id }, expectedSnapshot: plan.snapshot, expectedDigest: plan.digest, signer,
        now: () => plan.receipt.committed_at_ms + offset });
    };
    const rb = await receiptOf(db, 'late.boundary', 1);
    const rl = await receiptOf(db, 'late.fact', 1);
    const boundary = await signAt(rb.request_id, LATE_ATTESTATION_THRESHOLD_MS);
    assert.equal(boundary.late_attestation, false, 'exactly 10 minutes is not late');
    const late = await signAt(rl.request_id, LATE_ATTESTATION_THRESHOLD_MS + 1);
    assert.equal(late.late_attestation, true, 'more than 10 minutes is late');
    const vb = await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'late.boundary', 1);
    const vl = await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'late.fact', 1);
    assert.equal(vb.late_attestation, false);
    assert.equal(vl.late_attestation, true);
    const context = createLocalContext(db, { client: 'late-read', collections: ['shared'] });
    const call = async id => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id } } }), context)).result.structuredContent;
    const lateRead = await call('late.fact');
    assert.equal(lateRead.trust.signature.late_attestation, true);
    assert.equal(lateRead.attestation.late_attestation, true);
    assert.equal(lateRead.trust.signature.status, 'verified');
    assert.equal(lateRead.trust.signature.seq, late.seq);
    const boundaryRead = await call('late.boundary');
    assert.equal(boundaryRead.trust.signature.late_attestation, false);
    assert.equal(JSON.stringify(lateRead).includes('reapproved'), false, 'no re-approval signal is invented from timestamps');
  } finally { db.close(); }
});

/** 0.9.2 Trust Boundary lot A: offline encrypted verifiable recovery (AES-256-GCM + fixed scrypt), PTY prompts, fail-closed checks. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile, mkdir, readdir, symlink, lstat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { RecoverySqlite } from '../../src/memory/recovery/sqlite.mjs';
import { installSchema } from '../../src/memory/schema.mjs';
import { RETENTION_SCHEMA, exportCollection, purgeFact } from '../../src/memory/retention.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, attachPurgeAttestation } from '../../src/memory/attestation.mjs';
import { exportVerifiableCollection, validateVerifiableExport } from '../../src/memory/recovery/verifiable.mjs';
import {
  ENCRYPTED_RECOVERY_FORMAT, ENCRYPTED_RECOVERY_VERSION, RECOVERY_CONTAINER_MAGIC,
  SCRYPT_PROFILE, encryptVerifiableArchive, decryptVerifiableArchive, validateEncryptedContainer
} from '../../local/recovery-encrypted.mjs';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../../src/memory/recovery/cli.mjs', import.meta.url));
const OWNER = 'owner-demo', COL = 'shared';
const writer = { owner_id: OWNER, subject: 'client-write', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const reviewer = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export', 'memory:restore'] };
const SECRET = 'fictional-encrypted-recovery-pass-9f3a';
const WRONG = 'fictional-wrong-recovery-pass-0000';
const OTHER = 'fictional-encrypted-recovery-pass-DIFF';
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
mode = sys.argv[1]
args = sys.argv[2:]
secret = b'fictional-encrypted-recovery-pass-9f3a'
wrong = b'fictional-wrong-recovery-pass-0000'
other = b'fictional-encrypted-recovery-pass-DIFF'
master, slave = pty.openpty()
proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def drain(wait=0.0):
    global out
    end = time.time() + wait
    while True:
        timeout = max(0.0, min(0.1, end - time.time()))
        r, _, _ = select.select([master], [], [], timeout)
        if not r:
            if time.time() >= end: break
            continue
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
def wait_for(needle, timeout=20):
    global out
    end = time.time() + timeout
    while needle not in out and time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try: chunk = os.read(master, 4096)
            except OSError: break
            if not chunk: break
            out += chunk
    return needle in out
if mode == 'create':
    assert wait_for(b'New recovery passphrase'), out
    os.write(master, secret + b'\r')
    assert wait_for(b'Repeat recovery passphrase'), out
    os.write(master, secret + b'\r')
elif mode == 'create_mismatch':
    assert wait_for(b'New recovery passphrase'), out
    os.write(master, secret + b'\r')
    assert wait_for(b'Repeat recovery passphrase'), out
    os.write(master, other + b'\r')
elif mode == 'decrypt':
    assert wait_for(b'Recovery passphrase'), out
    os.write(master, secret + b'\r')
elif mode == 'decrypt_wrong':
    assert wait_for(b'Recovery passphrase'), out
    os.write(master, wrong + b'\r')
drain(0.5)
try: status = proc.wait(timeout=30)
except subprocess.TimeoutExpired:
    proc.kill(); status = 'timeout'
drain(0.3)
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

let dir;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'memory-encrypted-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function fresh(path = ':memory:') {
  const db = new RecoverySqlite(path);
  await installSchema(db);
  for (const sql of RETENTION_SCHEMA) await db.prepare(sql).run();
  return db;
}
async function put(db, id, content, expectedVersion = 0) {
  const p = await proposeFact(db, writer, { collection: COL, fact_id: id, operation: 'put', expected_version: expectedVersion, content, source: 'fictional-encrypted-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  return commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put');
}
async function sample(db) {
  const kp = await generateOwnerKeyPair();
  let signedAt = 100;
  await registerOwnerKey(db, reviewer, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional encrypted recovery key' }, 50);
  const sign = async requestId => attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: requestId, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  let p = await proposeFact(db, writer, { collection: COL, request_id: 'req-enc-1', fact_id: 'doc.encrypted', operation: 'put', expected_version: 0, content: 'FICTIONAL_ENCRYPTED_RECOVERY_TEXT', source: 'fictional-encrypted-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-enc-1');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-enc-2', fact_id: 'doc.encrypted', operation: 'put', expected_version: 1, content: 'FICTIONAL_ENCRYPTED_CORRECTED', source: 'fictional-encrypted-recovery', observed_at: '2020-01-02' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-enc-2');
  p = await proposeFact(db, writer, { collection: COL, request_id: 'req-enc-purge', fact_id: 'doc.encrypted.purged', operation: 'put', expected_version: 0, content: 'FICTIONAL_ENCRYPTED_PURGED_TEXT', source: 'fictional-encrypted-recovery', observed_at: '2020-01-01' });
  await approveProposal(db, reviewer, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest }); await commitProposal(db, writer, { collection: COL, proposal_id: p.proposal_id }, 'put'); await sign('req-enc-purge');
  await purgeFact(db, reviewer, { collection: COL, fact_id: 'doc.encrypted.purged' }, 500);
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'doc.encrypted.purged', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  await put(db, 'doc.unsigned', 'fictional unsigned legacy for encrypted recovery');
  await db.prepare('INSERT INTO memory_collection_settings(owner_id,collection_id,capacity,updated_at_ms) VALUES(?,?,?,?)').bind(OWNER, COL, 350, 1).run();
  return kp;
}
async function archiveForTest() {
  const source = await fresh();
  try {
    await sample(source);
    return await exportVerifiableCollection(source, reviewer, { collection: COL }, 1000);
  } finally { source.close(); }
}
function rewriteHeader(container, mutate) {
  const magicLength = RECOVERY_CONTAINER_MAGIC.length;
  const headerLength = container.readUInt32BE(magicLength);
  const header = JSON.parse(container.subarray(magicLength + 4, magicLength + 4 + headerLength).toString('utf8'));
  mutate(header);
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const lengthPrefix = Buffer.alloc(4); lengthPrefix.writeUInt32BE(headerBytes.length, 0);
  return Buffer.concat([container.subarray(0, magicLength), lengthPrefix, headerBytes, container.subarray(magicLength + 4 + headerLength)]);
}
function pty(mode, args) {
  const result = spawnSync('python3', ['-c', PTY_SCRIPT, mode, ...args], { cwd: dir, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, `PTY helper failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}
function lastJson(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{'));
  assert.ok(lines.length, `no JSON object in output: ${JSON.stringify(text)}`);
  return JSON.parse(lines.at(-1));
}
async function writeEncryptedFixture(archive, path, passphrase = SECRET) {
  const container = await encryptVerifiableArchive(archive, passphrase);
  await writeFile(path, container, { mode: 0o600 });
  await chmod(path, 0o600);
  return container;
}
async function missing(path) {
  await assert.rejects(lstat(path), error => error.code === 'ENOENT');
}

test('encrypted verifiable container: AES-256-GCM/scrypt roundtrip, fresh salt/nonce, authenticated header, rejections before KDF', async () => {
  const archive = await archiveForTest();
  const first = await encryptVerifiableArchive(archive, SECRET);
  const second = await encryptVerifiableArchive(archive, SECRET);
  assert.notDeepEqual(first, second);
  const parsedFirst = validateEncryptedContainer(first), parsedSecond = validateEncryptedContainer(second);
  assert.equal(parsedFirst.header.format, ENCRYPTED_RECOVERY_FORMAT);
  assert.equal(parsedFirst.header.version, ENCRYPTED_RECOVERY_VERSION);
  assert.equal(parsedFirst.header.cipher.alg, 'AES-256-GCM');
  assert.equal(parsedFirst.header.cipher.tag_bits, 128);
  assert.deepEqual(parsedFirst.header.kdf, { alg: 'scrypt', N: SCRYPT_PROFILE.N, r: SCRYPT_PROFILE.r, p: SCRYPT_PROFILE.p, key_length: 32, salt_b64: parsedFirst.header.kdf.salt_b64 });
  assert.equal(parsedFirst.header.kdf.N, 131072);
  assert.equal(parsedFirst.header.kdf.r, 8);
  assert.equal(parsedFirst.header.kdf.p, 1);
  assert.equal(parsedFirst.header.kdf.key_length, 32);
  assert.notEqual(parsedFirst.header.kdf.salt_b64, parsedSecond.header.kdf.salt_b64, 'salt must be fresh per encryption');
  assert.notEqual(parsedFirst.header.cipher.nonce_b64, parsedSecond.header.cipher.nonce_b64, 'nonce must be fresh per encryption');
  assert.equal(first.includes(Buffer.from('FICTIONAL_ENCRYPTED_RECOVERY_TEXT')), false);
  assert.equal(first.includes(Buffer.from('FICTIONAL_ENCRYPTED_CORRECTED')), false);
  assert.equal(first.includes(Buffer.from('fictional-encrypted-recovery-pass')), false);
  assert.equal(first.toString('latin1').includes('private_jwk'), false);

  const decrypted = await decryptVerifiableArchive(first, SECRET);
  assert.deepEqual(decrypted, archive);
  const summary = await validateVerifiableExport(reviewer, decrypted);
  assert.deepEqual([summary.verified_count, summary.unsigned_count, summary.purged_count], [2, 1, 1]);
  await assert.rejects(decryptVerifiableArchive(first, WRONG), error => error.code === 'RECOVERY_AUTHENTICATION_FAILED');

  // Ciphertext and tag tampering fail authentication rather than producing plaintext.
  const binaryTamper = Buffer.from(first); binaryTamper[Math.floor(binaryTamper.length / 2)] ^= 1;
  await assert.rejects(decryptVerifiableArchive(binaryTamper, SECRET), error => error.code === 'RECOVERY_AUTHENTICATION_FAILED');
  const tagTamper = Buffer.from(first); tagTamper[tagTamper.length - 1] ^= 1;
  await assert.rejects(decryptVerifiableArchive(tagTamper, SECRET), error => error.code === 'RECOVERY_AUTHENTICATION_FAILED');
  // Header is authenticated as AAD: changing a valid-looking salt parameter fails authentication.
  const headerTamper = rewriteHeader(first, header => { header.kdf.salt_b64 = Buffer.alloc(16, 1).toString('base64'); });
  await assert.rejects(decryptVerifiableArchive(headerTamper, SECRET), error => error.code === 'RECOVERY_AUTHENTICATION_FAILED');

  // Truncation and malformed magic are rejected before any prompt or KDF.
  assert.throws(() => validateEncryptedContainer(first.subarray(0, 10)), error => error.code === 'RECOVERY_TRUNCATED');
  assert.throws(() => validateEncryptedContainer(first.subarray(0, 12 + 5)), error => error.code === 'RECOVERY_TRUNCATED');
  await assert.rejects(decryptVerifiableArchive(first.subarray(0, first.length - 1), SECRET), error => error.code === 'RECOVERY_AUTHENTICATION_FAILED');
  const badMagic = Buffer.from(first); badMagic[0] ^= 1;
  assert.throws(() => validateEncryptedContainer(badMagic), error => error.code === 'RECOVERY_CONTAINER_INVALID');

  // Version downgrade and KDF profile downgrade/excess are refused before deriving a key.
  const oldVersion = rewriteHeader(first, header => { header.version = 0; });
  assert.throws(() => validateEncryptedContainer(oldVersion), error => error.code === 'RECOVERY_VERSION_UNSUPPORTED');
  const newVersion = rewriteHeader(first, header => { header.version = 2; });
  assert.throws(() => validateEncryptedContainer(newVersion), error => error.code === 'RECOVERY_VERSION_UNSUPPORTED');
  const excessiveKdf = rewriteHeader(first, header => { header.kdf.N = 1 << 24; });
  assert.throws(() => validateEncryptedContainer(excessiveKdf), error => error.code === 'RECOVERY_KDF_PROFILE_INVALID');
  const downgradedKdf = rewriteHeader(first, header => { header.kdf.N = 1 << 14; });
  assert.throws(() => validateEncryptedContainer(downgradedKdf), error => error.code === 'RECOVERY_KDF_PROFILE_INVALID');
  const wrongR = rewriteHeader(first, header => { header.kdf.r = 1; });
  assert.throws(() => validateEncryptedContainer(wrongR), error => error.code === 'RECOVERY_KDF_PROFILE_INVALID');
  await assert.rejects(decryptVerifiableArchive(excessiveKdf, SECRET), error => error.code === 'RECOVERY_KDF_PROFILE_INVALID');
});

test('PTY CLI: encrypted backup, restore and verify roundtrip with hidden confirmation, 0600 files, no secret echo or plaintext temp', { skip: !hasPython }, async () => {
  const sourcePath = join(dir, 'source.sqlite');
  const source = await fresh(sourcePath);
  await sample(source);
  source.close();
  const encryptedPath = join(dir, 'archive.smenc');
  const target = join(dir, 'restored-encrypted');

  const created = pty('create', [process.execPath, CLI, 'backup-verifiable-encrypted', '--database', sourcePath, '--owner', OWNER, '--collection', COL, '--output', encryptedPath]);
  assert.equal(created.status, 0, created.output);
  assert.equal(created.output.includes(SECRET), false, 'secret must not be echoed by the PTY');
  const packed = lastJson(created.output);
  assert.equal(packed.status, 'verifiable_packed');
  assert.equal(packed.archive_encrypted, true);
  assert.equal(packed.plaintext_temp, false);
  assert.equal(packed.cipher.alg, 'AES-256-GCM');
  assert.equal(packed.kdf.N, 131072);
  assert.equal(packed.capacity, 350);
  assert.equal(packed.receipts, 4);
  assert.equal(JSON.stringify(packed).includes(SECRET), false, 'secret must not be in CLI output');
  assert.equal((await stat(encryptedPath)).mode & 0o777, 0o600);
  const raw = await readFile(encryptedPath);
  assert.equal(raw.includes(Buffer.from('FICTIONAL_ENCRYPTED')), false);
  assert.equal(raw.includes(Buffer.from('private_jwk')), false);
  assert.equal(raw.includes(Buffer.from('fictional-encrypted-recovery-pass')), false);
  assert.deepEqual((await readdir(dir)).sort(), ['archive.smenc', 'source.sqlite'], 'no plaintext temporary archive is left behind');

  const restoredRun = pty('decrypt', [process.execPath, CLI, 'restore-verifiable-encrypted', '--archive', encryptedPath, '--owner', OWNER, '--collection', COL, '--target', target]);
  assert.equal(restoredRun.status, 0, restoredRun.output);
  assert.equal(restoredRun.output.includes(SECRET), false);
  const restored = lastJson(restoredRun.output);
  assert.equal(restored.status, 'verifiable_restored');
  assert.equal(restored.archive_encrypted, true);
  assert.equal(restored.chain_status, 'partial');
  assert.equal(restored.capacity, 350);
  assert.equal(restored.lexical_complete, true);
  assert.equal(restored.authentication_restored, false);
  assert.equal(restored.verified_count, 2);
  assert.equal(restored.unsigned_count, 1);
  assert.equal((await stat(join(target, 'memory.sqlite'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(target, 'restore.json'))).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(restored).includes(SECRET), false);

  const verifiedRun = pty('decrypt', [process.execPath, CLI, 'verify-verifiable-encrypted', '--archive', encryptedPath, '--owner', OWNER, '--collection', COL, '--target', target]);
  assert.equal(verifiedRun.status, 0, verifiedRun.output);
  assert.equal(verifiedRun.output.includes(SECRET), false);
  const verified = lastJson(verifiedRun.output);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.archive_encrypted, true);
  assert.equal(verified.canonical_matches, true);
  assert.equal(verified.capacity_matches, true);
  assert.equal(verified.attestation_status, 'partial');
  assert.equal(JSON.stringify(verified).includes(SECRET), false);
});

test('encrypted restore fails closed on wrong passphrase, tampered/truncated container, existing target and symlink before writing', async () => {
  const archive = await archiveForTest();
  const encryptedPath = join(dir, 'archive.smenc');
  const original = await writeEncryptedFixture(archive, encryptedPath);

  const wrongTarget = join(dir, 'wrong-target');
  if (hasPython) {
    const wrongRun = pty('decrypt_wrong', [process.execPath, CLI, 'restore-verifiable-encrypted', '--archive', encryptedPath, '--owner', OWNER, '--collection', COL, '--target', wrongTarget]);
    assert.notEqual(wrongRun.status, 0);
    assert.equal(wrongRun.output.includes(WRONG), false);
    assert.equal(wrongRun.output.includes(SECRET), false);
    assert.equal(lastJson(wrongRun.output).error, 'RECOVERY_AUTHENTICATION_FAILED');
    await missing(wrongTarget);

    const tamperPath = join(dir, 'tampered.smenc');
    const tampered = Buffer.from(original); tampered[Math.floor(tampered.length / 2)] ^= 1;
    await writeFile(tamperPath, tampered, { mode: 0o600 });
    const tamperRun = pty('decrypt', [process.execPath, CLI, 'restore-verifiable-encrypted', '--archive', tamperPath, '--owner', OWNER, '--collection', COL, '--target', join(dir, 'tamper-target')]);
    assert.notEqual(tamperRun.status, 0);
    assert.equal(lastJson(tamperRun.output).error, 'RECOVERY_AUTHENTICATION_FAILED');
    await missing(join(dir, 'tamper-target'));

    const existing = join(dir, 'existing-target');
    await mkdir(existing, { mode: 0o700 });
    await writeFile(join(existing, 'marker.txt'), 'fictional marker\n');
    const existingRun = pty('decrypt', [process.execPath, CLI, 'restore-verifiable-encrypted', '--archive', encryptedPath, '--owner', OWNER, '--collection', COL, '--target', existing]);
    assert.notEqual(existingRun.status, 0);
    assert.equal(lastJson(existingRun.output).error, 'EEXIST');
    assert.equal(await readFile(join(existing, 'marker.txt'), 'utf8'), 'fictional marker\n');
    assert.deepEqual(await readdir(existing), ['marker.txt']);
  }

  // A truncated header is rejected before prompting (non-interactive call proves no prompt/KDF or target write).
  const truncatedPath = join(dir, 'truncated.smenc');
  await writeFile(truncatedPath, original.subarray(0, 20), { mode: 0o600 });
  const truncated = spawnSync(process.execPath, [CLI, 'restore-verifiable-encrypted', '--archive', truncatedPath, '--owner', OWNER, '--collection', COL, '--target', join(dir, 'truncated-target')], { encoding: 'utf8' });
  assert.equal(truncated.status, 1);
  assert.equal(lastJson(truncated.stderr).error, 'RECOVERY_TRUNCATED');
  await missing(join(dir, 'truncated-target'));

  // KDF excess is refused pre-KDF even without a TTY (no prompt happens).
  const excessivePath = join(dir, 'excessive.smenc');
  await writeFile(excessivePath, rewriteHeader(original, header => { header.kdf.N = 1 << 24; }), { mode: 0o600 });
  const excessive = spawnSync(process.execPath, [CLI, 'verify-verifiable-encrypted', '--archive', excessivePath, '--owner', OWNER, '--collection', COL, '--target', join(dir, 'any-target')], { encoding: 'utf8' });
  assert.equal(excessive.status, 1);
  assert.equal(lastJson(excessive.stderr).error, 'RECOVERY_KDF_PROFILE_INVALID');

  // Version downgrade is refused pre-KDF.
  const downgradePath = join(dir, 'downgrade.smenc');
  await writeFile(downgradePath, rewriteHeader(original, header => { header.version = 0; }), { mode: 0o600 });
  const downgrade = spawnSync(process.execPath, [CLI, 'restore-verifiable-encrypted', '--archive', downgradePath, '--owner', OWNER, '--collection', COL, '--target', join(dir, 'downgrade-target')], { encoding: 'utf8' });
  assert.equal(downgrade.status, 1);
  assert.equal(lastJson(downgrade.stderr).error, 'RECOVERY_VERSION_UNSUPPORTED');
  await missing(join(dir, 'downgrade-target'));

  // Archive symlink is refused without following it.
  const linkedArchive = join(dir, 'linked.smenc');
  await symlink(encryptedPath, linkedArchive);
  const linked = spawnSync(process.execPath, [CLI, 'restore-verifiable-encrypted', '--archive', linkedArchive, '--owner', OWNER, '--collection', COL, '--target', join(dir, 'linked-target')], { encoding: 'utf8' });
  assert.equal(linked.status, 1);
  assert.equal(lastJson(linked.stderr).error, 'RECOVERY_SYMLINK_DENIED');
  await missing(join(dir, 'linked-target'));
});

test('encrypted backup CLI: confirmation mismatch, no overwrite, no symlink, TTY required and no argv/env passphrase fallback', async () => {
  const sourcePath = join(dir, 'source.sqlite');
  const source = await fresh(sourcePath);
  await sample(source);
  source.close();
  const baseArgs = [CLI, 'backup-verifiable-encrypted', '--database', sourcePath, '--owner', OWNER, '--collection', COL];
  const newTarget = join(dir, 'new-encrypted.smenc');

  if (hasPython) {
    const mismatch = pty('create_mismatch', [process.execPath, ...baseArgs, '--output', join(dir, 'mismatch.smenc')]);
    assert.notEqual(mismatch.status, 0);
    assert.equal(mismatch.output.includes(SECRET), false);
    assert.equal(mismatch.output.includes(OTHER), false);
    assert.equal(lastJson(mismatch.output).error, 'RECOVERY_PASSPHRASE_MISMATCH');
    await missing(join(dir, 'mismatch.smenc'));
  }

  // No TTY: refuses even when passphrase-like environment variables are set; nothing is created and no env value is used.
  const noTty = spawnSync(process.execPath, [...baseArgs, '--output', newTarget], {
    encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_RECOVERY_PASSPHRASE: SECRET, RECOVERY_PASSPHRASE: SECRET }
  });
  assert.equal(noTty.status, 1);
  assert.equal(lastJson(noTty.stderr).error, 'RECOVERY_TTY_REQUIRED');
  assert.equal(JSON.stringify(noTty).includes(SECRET), false);
  await missing(newTarget);

  // Passphrase-like CLI options are not accepted at all (usage error, no prompt).
  const withArg = spawnSync(process.execPath, [...baseArgs, '--output', newTarget, '--passphrase', SECRET], { encoding: 'utf8' });
  assert.equal(withArg.status, 1);
  assert.equal(lastJson(withArg.stderr).error, 'RECOVERY_USAGE');
  await missing(newTarget);

  const existingOutput = join(dir, 'existing.smenc');
  await writeFile(existingOutput, 'fictional existing content\n', { mode: 0o600 });
  const overwrite = spawnSync(process.execPath, [...baseArgs, '--output', existingOutput], { encoding: 'utf8' });
  assert.equal(overwrite.status, 1);
  assert.equal(lastJson(overwrite.stderr).error, 'EEXIST');
  assert.equal(await readFile(existingOutput, 'utf8'), 'fictional existing content\n');

  const symlinkOutput = join(dir, 'symlink.smenc');
  const untouched = join(dir, 'untouched.txt');
  await writeFile(untouched, 'fictional untouched\n', { mode: 0o600 });
  await symlink(untouched, symlinkOutput);
  const symlinked = spawnSync(process.execPath, [...baseArgs, '--output', symlinkOutput], { encoding: 'utf8' });
  assert.equal(symlinked.status, 1);
  assert.equal(lastJson(symlinked.stderr).error, 'RECOVERY_SYMLINK_DENIED');
  assert.equal(await readFile(untouched, 'utf8'), 'fictional untouched\n');

  // The legacy plaintext verifiable path is preserved and remains a separate explicit command.
  const plainPath = join(dir, 'plain.json');
  const plain = JSON.parse((await run(process.execPath, [CLI, 'backup-verifiable', '--database', sourcePath, '--owner', OWNER, '--collection', COL, '--output', plainPath])).stdout);
  assert.equal(plain.status, 'verifiable_packed');
  assert.equal(plain.archive_encrypted, undefined);
  assert.equal(/FICTIONAL_ENCRYPTED_RECOVERY_TEXT/.test(await readFile(plainPath, 'utf8')), true);
});

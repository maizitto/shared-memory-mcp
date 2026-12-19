import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { LocalDb } from '../../local/db.mjs';
import { assistantPrincipal, createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { encryptVerifiableArchive, decryptVerifiableArchive, writeEncryptedContainer, readEncryptedContainer } from '../../local/recovery-encrypted.mjs';
import { generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation } from '../../src/memory/attestation.mjs';
import { proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { exportVerifiableCollection, restoreVerifiableCollection } from '../../src/memory/recovery/verifiable.mjs';

const collection = 'shared', ownerId = 'local-owner';
const writer = assistantPrincipal(), owner = ownerPrincipal();
const restorer = { ...owner, scopes: [...owner.scopes, 'memory:restore'] };
const id = 'fiction.pin', content = 'Fictional lighthouse anchor summary.';
const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');
function confirmPresence({ payload, digest }) {
  assert.equal(sha(payload), digest);
  return { confirmed: true, digest };
}
const freshFile = path => closeSync(openSync(path, 'wx', 0o600));
let rpcId = 0;
const rpc = async (ctx, method, params) => JSON.parse(await handleLine(
  JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), ctx));
const call = (ctx, name, args) => rpc(ctx, 'tools/call', { name, arguments: { collection, ...args } });
const get = async (ctx, factId = id) => (await call(ctx, 'get_fact', { id: factId })).result?.structuredContent;
const getMessage = (factId = id) => ({ method: 'tools/call', params: { name: 'get_fact', arguments: { collection, id: factId } } });

function runCli({ root, dbPath, keysDir }, args, { message, envKeys = false, ...options } = {}) {
  const env = { ...process.env, SHARED_MEMORY_HOME: root, SHARED_MEMORY_KEYS_DIR: envKeys ? keysDir : join(root, 'unused-keys') };
  delete env.SHARED_MEMORY_ATTESTATION;
  return spawnSync(process.execPath, [CLI, '--db', dbPath, ...(envKeys ? [] : ['--keys-dir', keysDir]), ...args], {
    env, encoding: 'utf8', timeout: 8000, ...options,
    ...(message && { input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, ...message })}\n` })
  });
}

function getStdio(fixture, factId = id, options) {
  const result = runCli(fixture, ['serve', '--strict'], { message: getMessage(factId), ...options });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).result?.structuredContent;
}

function statusCli(fixture, keyId = fixture.input.keyId) {
  const result = runCli(fixture, ['keys', 'anchor-status', keyId, '--json']);
  return { code: result.status, ...JSON.parse(result.stdout) };
}

async function put(db, factId, extra = {}) {
  const proposal = await proposeFact(db, writer, {
    collection, operation: 'put', fact_id: factId, expected_version: 0,
    observed_at: '2020-01-01', content: factId === id ? content : `Fictional fixture ${factId}.`,
    source: 'fictional test', ...extra
  });
  await approveProposal(db, owner, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
  await commitProposal(db, writer, { collection, proposal_id: proposal.proposal_id }, 'put');
  return proposal.command.request_id;
}

async function setup(t, { expires_at, secondSigner = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'memory-anchor-integration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'memory.db'), keysDir = join(root, 'keys');
  const anchorsPath = join(keysDir, 'anchors.json');
  mkdirSync(keysDir, { mode: 0o700 });
  freshFile(dbPath);
  const open = async (path = dbPath) => {
    const binding = await openAnchorRuntime({ dbPath: path, keysDir });
    t.after(() => { if (binding.db.raw.isOpen) binding.db.close(); });
    return binding;
  };
  const binding = await open();
  const { db } = binding;
  const key = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional signer' });
  const sign = (request_id, signer = key) => attachReceiptAttestation(db, { owner_id: ownerId, collection_id: collection,
    request_id, key_id: signer.key_id, private_jwk: signer.private_jwk });
  let dependencyKey;
  if (secondSigner) {
    dependencyKey = await generateOwnerKeyPair();
    await registerOwnerKey(db, owner, { key_id: dependencyKey.key_id, public_jwk: dependencyKey.public_jwk, label: 'fictional second signer' });
  }
  await sign(await put(db, 'fixture.dependency'), dependencyKey);
  await sign(await put(db, id, { witnesses: [{ kind: 'fact_version', fact_id: 'fixture.dependency', version: 1 }],
    ...(expires_at && { expires_at }) }));
  const { crv, kty, x, y } = key.public_jwk;
  const expectedFingerprint = sha(JSON.stringify({ crv, kty, x, y }));
  const input = { ownerId, keyId: key.key_id, expectedFingerprint };
  const anchor = (target = binding) => target.anchorKey({ ...input, confirmPresence });
  const ctx = (mode = 'strict', verifier = binding.anchorVerifier) => createLocalContext(db, { attestationMode: mode, anchorVerifier: verifier });
  return { root, dbPath, keysDir, anchorsPath, db, binding, open, ctx, anchor, input };
}

test('real local tools, JSON and Markdown resources, and out-of-band prompt metadata', async t => {
  const { db, ctx, anchor } = await setup(t);
  const missing = await get(ctx());
  assert.equal(missing.attestation.status, 'verified');
  assert.equal(missing.trust.trusted, true);
  assert.equal(missing.trust.anchor_status, 'absent');
  assert.equal(missing.trust.trusted_anchored, false);
  await anchor();
  await put(db, 'fiction.unsigned');
  const strict = ctx(), advisory = ctx('advisory');
  const found = await get(strict);
  assert.equal(found.trust.trusted, true);
  assert.equal(found.trust.anchored, true);
  assert.equal(found.trust.signature.anchored, true);
  assert.equal(found.trust.trusted_anchored, true);
  assert.equal((await get(strict, 'fixture.dependency')).trust.trusted_anchored, false);
  assert.equal((await get(advisory, 'fiction.unsigned')).trust.anchor_status, 'not_checked');
  for (const [name, args, array] of [
    ['list_facts', {}, 'facts'], ['search_facts', { query: id, mode: 'exact' }, 'candidates'],
    ['get_memory_changes', { since: '2000-01-01' }, 'changes']
  ]) {
    const packet = await call(strict, name, args);
    const found = packet.result.structuredContent[array].find(row => row.id === id);
    assert.ok(found, `${name}: ${JSON.stringify(packet.result.structuredContent)}`);
    assert.equal(found.trust.anchor_status, 'matched', name);
  }
  const single = await rpc(strict, 'resources/read', { uri: `memory://shared/${id}` });
  assert.equal(JSON.parse(single.result.contents[0].text).trust.trusted_anchored, true);
  const grouped = await rpc(strict, 'resources/read', { uri: 'memory://shared' });
  assert.match(grouped.result.contents[0].text, /anchor: matched; trusted_anchored: true/);
  const promptParams = { name: 'memory-context', arguments: { collection, budget: '450', topic: 'lighthouse' } };
  const shown = await rpc(strict, 'prompts/get', promptParams);
  const original = await rpc(createLocalContext(db, { attestationMode: 'strict' }), 'prompts/get', promptParams);
  assert.equal(shown.result.messages[0].content.text, original.result.messages[0].content.text);
  assert.ok(shown.result._meta['shared-memory/anchors'].some(entry => entry.id === id && entry.anchor_status === 'matched'));
  let called = false;
  const disabled = await get(ctx('off', () => { called = true; }));
  assert.equal(called, false);
  assert.equal(disabled.trust.anchored, false);
});

test('mismatch and provider/store errors remain separate, sanitized and do not downgrade signature policy', async t => {
  const { root, anchorsPath, ctx, anchor } = await setup(t);
  await anchor();
  const snapshot = readFileSync(anchorsPath, 'utf8');
  const data = JSON.parse(snapshot);
  const realFingerprint = data.entries[0].fingerprint;
  data.entries[0].fingerprint = `${realFingerprint.slice(0, -1)}${realFingerprint.endsWith('0') ? '1' : '0'}`;
  writeFileSync(anchorsPath, `${JSON.stringify(data)}\n`);
  assert.equal((await get(ctx())).trust.anchor_status, 'mismatch');
  writeFileSync(anchorsPath, 'corrupted private contents');
  const bad = await get(ctx());
  assert.equal(bad.attestation.status, 'verified');
  assert.equal(bad.trust.anchor_status, 'error');
  assert.equal(JSON.stringify(bad).includes('corrupted private contents'), false);
  for (const provider of [
    () => { throw new Error(root); },
    () => ({ status: 'matched', anchored: false, reason: root }),
    () => ({ status: 'absent', anchored: true })
  ]) {
    const bad = await get(ctx('strict', provider));
    assert.equal(bad.trust.anchor_status, 'error');
    assert.equal(bad.trust.trusted_anchored, false);
    assert.equal(JSON.stringify(bad).includes(root), false);
  }
});

test('operator requires an out-of-band fingerprint, explicit provider, and an unchanged canonical key', async t => {
  const { db, binding, anchorsPath, input } = await setup(t);
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    await assert.rejects(binding.anchorKeyFromTerminal(input), { code: 'ANCHOR_TTY_REQUIRED' });
  }
  await assert.rejects(binding.anchorKey(input), { code: 'ANCHOR_PRESENCE_UNAVAILABLE' });
  await assert.rejects(binding.anchorKey({
    ...input, expectedFingerprint: '0'.repeat(64), confirmPresence() { assert.fail('must not prompt'); }
  }), { code: 'ANCHOR_FINGERPRINT_MISMATCH' });
  await assert.rejects(binding.anchorKey({ ...input, async confirmPresence(request) {
    db.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=1 WHERE key_id=?').run(input.keyId);
    return confirmPresence(request);
  } }), { code: 'ANCHOR_KEY_CHANGED' });
  assert.equal(existsSync(anchorsPath), false);
});

test('whole-response fence withholds stale text after a purge on the same connection', async t => {
  const { db, binding, ctx, anchor } = await setup(t, { secondSigner: true });
  await anchor();
  let looked = 0;
  const output = await call(ctx('advisory', async (query, liveDb) => {
    const answer = binding.anchorVerifier(query, liveDb);
    if (++looked === 2) await purgeFact(db, owner, { collection, fact_id: 'fixture.dependency' });
    return answer;
  }), 'list_facts', {});
  assert.equal(looked, 2);
  assert.equal(output.error?.data?.reason, 'READ_SNAPSHOT_CHANGED');
  assert.equal(JSON.stringify(output).includes(content), false);
  assert.equal(JSON.stringify(output).includes('Fictional fixture fixture.dependency.'), false);
});

test('other SQLite connection writes and expiry crossing during lookup fail closed', async t => {
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const { dbPath, binding, ctx, anchor } = await setup(t, { expires_at: expiresAt });
  await anchor();
  const second = new LocalDb(dbPath);
  t.after(() => second.close());
  const changed = await call(ctx('strict', async (query, db) => {
    const answer = binding.anchorVerifier(query, db);
    second.raw.prepare('UPDATE memory_facts SET updated_at_ms=updated_at_ms+1 WHERE id=?').run(id);
    return answer;
  }), 'get_fact', { id });
  assert.equal(changed.error?.data?.reason, 'READ_SNAPSHOT_CHANGED');
  t.mock.method(Date, 'now', Date.now);
  const expired = await call(ctx('advisory', (query, db) => {
    const answer = binding.anchorVerifier(query, db);
    Date.now.mock.mockImplementation(() => Date.parse(expiresAt));
    return answer;
  }), 'get_fact', { id });
  assert.equal(expired.error?.data?.reason, 'READ_SNAPSHOT_CHANGED');
});

test('binding refuses an unsafe SQLite sidecar and cannot be used with a different SQLite handle', async t => {
  const { root, dbPath, keysDir, binding } = await setup(t);
  const another = new LocalDb(dbPath);
  t.after(() => another.close());
  const response = await call(createLocalContext(another, { attestationMode: 'strict', anchorVerifier: binding.anchorVerifier }), 'get_fact', { id });
  assert.equal(response.error?.data?.reason, 'READ_SNAPSHOT_CHANGED');
  const path = join(root, 'unsafe.db');
  freshFile(path);
  symlinkSync(dbPath, `${path}-wal`);
  await assert.rejects(openAnchorRuntime({ dbPath: path, keysDir }), { code: 'ANCHOR_UNSAFE_SIDECAR' });
});

test('a late anchor-store change or SQLite path replacement does not leave a stale trust signal', async t => {
  const { binding, anchorsPath, dbPath, ctx, anchor } = await setup(t);
  await anchor();
  const storeChanged = Object.assign(async (query, db) => {
    const result = binding.anchorVerifier(query, db);
    rmSync(anchorsPath);
    return result;
  }, { recheck: binding.anchorVerifier.recheck, databaseIsCurrent: binding.anchorVerifier.databaseIsCurrent });
  const read = await call(ctx('strict', storeChanged), 'get_fact', { id });
  assert.equal(read.error?.data?.reason, 'ANCHOR_SNAPSHOT_CHANGED');
  const replacedDb = Object.assign(async (query, db) => {
    const result = binding.anchorVerifier(query, db);
    freshFile(`${dbPath}.replacement`);
    renameSync(`${dbPath}.replacement`, dbPath);
    return result;
  }, { recheck: binding.anchorVerifier.recheck, databaseIsCurrent: binding.anchorVerifier.databaseIsCurrent });
  const secondRead = await call(ctx('strict', replacedDb), 'get_fact', { id });
  assert.equal(secondRead.error?.data?.reason, 'READ_SNAPSHOT_CHANGED');
});

test('encrypted verifiable backup roundtrip restores signed facts with no inherited anchor in the reused keysDir', async t => {
  const fixture = await setup(t);
  const { root, db, dbPath, keysDir, anchorsPath, ctx, open, anchor } = fixture;
  await anchor();
  assert.equal((await get(ctx())).trust.trusted_anchored, true);
  assert.equal(getStdio(fixture, id, { envKeys: true }).trust.trusted_anchored, true);
  const before = readFileSync(anchorsPath);
  const { instance_id } = JSON.parse(before).entries[0];
  const archive = await exportVerifiableCollection(db, owner, { collection });
  assert.equal(JSON.stringify(archive).includes(instance_id), false);
  assert.doesNotMatch(JSON.stringify(archive), /"anchors"|"instance_id"/);
  const passphrase = 'fictional integration recovery only';
  const containerPath = join(root, 'backup.smrec');
  await writeEncryptedContainer(containerPath, await encryptVerifiableArchive(archive, passphrase));
  const restoredArchive = await decryptVerifiableArchive(await readEncryptedContainer(containerPath), passphrase);
  const target = join(root, 'target.db');
  freshFile(target);
  const restore = await open(target);
  await restoreVerifiableCollection(restore.db, restorer, restoredArchive);
  assert.deepEqual(readFileSync(anchorsPath), before);
  restore.db.close();
  db.close();
  renameSync(target, dbPath);
  const reopened = await openAnchorRuntime({ dbPath, keysDir });
  t.after(() => reopened.db.close());
  const restoredCtx = createLocalContext(reopened.db, { attestationMode: 'strict', anchorVerifier: reopened.anchorVerifier });
  const fact = await get(restoredCtx);
  assert.equal(fact.content, content);
  assert.equal(fact.attestation.status, 'verified');
  assert.equal(fact.trust.trusted, true);
  assert.equal(fact.trust.anchor_status, 'absent');
  assert.equal(fact.trust.trusted_anchored, false);
  assert.equal(getStdio(fixture).trust.anchor_status, 'absent');
  assert.equal(statusCli(fixture).status, 'absent');
  await anchor(reopened);
  assert.equal(getStdio(fixture).trust.trusted_anchored, true);
});

test('CLI first-run serve and :memory: continue working; unsafe paths fail without creating the DB', async t => {
  const { root } = await setup(t);
  const dbPath = join(root, 'first-run', 'nested', 'local.db');
  const keysDir = join(root, 'first-run', 'keys');
  const message = { method: 'tools/list' };
  const result = runCli({ root, dbPath: ':memory:', keysDir }, ['serve'], { message });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).result.tools.some(tool => tool.name === 'get_fact'));
  const fresh = runCli({ root, dbPath, keysDir }, ['serve'], { message });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  assert.equal(existsSync(keysDir), false);
  const unsafe = join(root, 'unsafe-keys');
  mkdirSync(unsafe, { mode: 0o700 });
  chmodSync(unsafe, 0o755);
  const refused = runCli({ root, dbPath: `${dbPath}.missing`, keysDir: unsafe }, ['serve', '--attestation', 'advisory'], { message });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /ANCHOR_INSECURE_PATH/);
  assert.ok(refused.stderr.includes(unsafe), refused.stderr);
  assert.match(refused.stderr, /0700/);
  assert.equal(refused.stdout, '');
  assert.equal(existsSync(`${dbPath}.missing`), false);
  symlinkSync(dbPath, `${dbPath}.link`);
  assert.equal(runCli({ root, dbPath: `${dbPath}.link`, keysDir }, ['serve'], { message }).stderr.trim(), 'ANCHOR_SYMLINK');
});

test('CLI anchor-status and MCP distinguish missing pins, missing keys and revocation without promoting unsigned data', async t => {
  const fixture = await setup(t);
  const { db, input, anchor } = fixture;
  assert.equal(statusCli(fixture).status, 'absent');
  assert.equal(getStdio(fixture).trust.anchor_status, 'absent');
  const missing = statusCli(fixture, `k-${'0'.repeat(24)}`);
  assert.equal(missing.code, 1);
  assert.equal(missing.status, 'key_missing');
  await anchor();
  const tools = runCli(fixture, ['serve'], { message: { method: 'tools/list' } });
  assert.ok(JSON.parse(tools.stdout).result.tools.every(tool => !tool.name.includes('anchor')));
  const revoked = runCli(fixture, ['keys', 'revoke', input.keyId, '--json']);
  assert.equal(revoked.status, 0, revoked.stderr);
  const now = statusCli(fixture);
  assert.equal(now.status, 'matched');
  assert.equal(now.revocation_mode, 'sequence');
  const historical = getStdio(fixture);
  assert.equal(historical.attestation.status, 'verified');
  assert.equal(historical.trust.trusted_anchored, true); // valid at the revocation cutoff
  await put(db, 'fixture.after-revoke');
  const unsigned = getStdio(fixture, 'fixture.after-revoke');
  assert.equal(unsigned.error, 'TAMPERED_RECORD');
  assert.equal(unsigned.attestation_status, 'unsigned');
});

test('running CLI stdio rejects a replaced database before reads or proposals even in off mode', { timeout: 20000 }, async t => {
  const { db, dbPath, keysDir } = await setup(t);
  db.close();
  const child = spawn(process.execPath, [CLI, '--db', dbPath, '--keys-dir', keysDir, 'serve', '--attestation', 'off'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => { child.stdin.destroy(); if (child.exitCode === null) child.kill(); });
  const request = async (id, message) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...message })}\n`);
    const line = await lines.next();
    assert.equal(line.done, false);
    return JSON.parse(line.value);
  };
  assert.equal((await request(1, getMessage())).result.structuredContent.content, content);
  freshFile(`${dbPath}.new`);
  renameSync(`${dbPath}.new`, dbPath);
  assert.equal((await request(2, getMessage())).error.data.reason, 'READ_SNAPSHOT_CHANGED');
  const write = await request(3, { method: 'tools/call', params: { name: 'propose_fact',
    arguments: { collection, operation: 'put', fact_id: 'fiction.not-saved', content: 'Fictional discarded.', source: 'test', expected_version: 0 } } });
  assert.equal(write.error.data.reason, 'READ_SNAPSHOT_CHANGED');
  assert.equal(statSync(dbPath).size, 0);
  child.stdin.end();
});

const hasPty = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0;

test('interactive operator: wrong digest refuses; typing the exact digest in a PTY anchors', { skip: !hasPty }, async t => {
  const fixture = await setup(t);
  const { binding, input, root, dbPath, keysDir, anchorsPath } = fixture;
  binding.db.close();
  const ptyScript = String.raw`
import errno, os, pty, re, select, subprocess, sys, time
mode, *args = sys.argv[1:]
master, slave = pty.openpty()
proc = subprocess.Popen(args, stdin=slave, stderr=slave, stdout=slave)
os.close(slave)
data, sent = b'', False
deadline = time.monotonic() + 8
try:
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.1)[0]:
            continue
        try: chunk = os.read(master, 8192)
        except OSError as e:
            if e.errno != errno.EIO: raise
            break
        if not chunk: break
        data += chunk
        if not sent and b'Type the full operation digest to confirm:' in data:
            digest = re.search(rb'Operation digest: ([0-9a-f]{64})', data).group(1)
            os.write(master, (digest if mode == '1' else b'0' * 64) + b'\r')
            sent = True
    print(data.decode(errors='replace'))
    assert sent == (mode != 'hardware')
    status = proc.wait(timeout=10)
    assert status == (0 if mode == '1' else 1)
finally:
    if proc.poll() is None: proc.kill()
    os.close(master)
`;
  const args = ['keys', 'anchor', input.keyId, '--fingerprint', input.expectedFingerprint, '--json'];
  assert.equal(runCli(fixture, args).stderr.trim(), 'ANCHOR_TTY_REQUIRED');
  assert.equal(runCli(fixture, ['keys', 'anchor', input.keyId]).status, 2);
  const descriptor = join(keysDir, `${input.keyId}.json`);
  writeFileSync(descriptor, JSON.stringify({ format: 'shared-memory-external-signer-v1', provider: 'presence-v1', key_id: input.keyId }), { mode: 0o600 });
  for (const mode of ['hardware', '0', '1']) {
    const observed = spawnSync('python3', ['-c', ptyScript, mode, process.execPath, CLI,
      '--db', dbPath, '--keys-dir', keysDir, ...args], { encoding: 'utf8', timeout: 12_000, cwd: root });
    assert.equal(observed.status, 0, `${observed.stdout}\n${observed.stderr}`);
    if (mode === 'hardware') {
      assert.match(observed.stdout, /ANCHOR_STRONG_PROVIDER_REQUIRED/);
      assert.doesNotMatch(observed.stdout, /Operation digest:/);
      rmSync(descriptor);
    } else {
      assert.match(observed.stdout, /terminal confirmation, not hardware presence/);
      assert.match(observed.stdout, mode === '1' ? /"confirmation":"terminal_digest"/ : /ANCHOR_PRESENCE_NOT_CONFIRMED/);
    }
    assert.equal(existsSync(anchorsPath), mode === '1');
  }
  assert.equal(statusCli(fixture).status, 'matched');
  assert.equal(getStdio(fixture).trust.trusted_anchored, true);
  if (process.platform === 'darwin' && root.startsWith('/private/var/')) {
    const alias = path => path.replace(/^\/private\/var\//, '/var/');
    assert.equal(getStdio({ ...fixture, dbPath: alias(dbPath), keysDir: alias(keysDir) }).trust.trusted_anchored, true);
  }
});

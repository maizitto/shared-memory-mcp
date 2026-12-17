/** CLI sync end-to-end: signed push/pull over a loopback /memory/sync server, verify --strict, token handling. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LocalDb, openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey, loadLocalSigner } from '../../local/keys.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { registerOwnerKey, verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { handleMemorySyncRoute } from '../../src/memory/review/sync-route.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const TOKEN = 'fictional-sync-token-7f3a9c2e';

let dir, dbAPath, dbBPath, keysDir, tokenFile, remoteDb, server, remoteUrl;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-sync-'));
  dbAPath = join(dir, 'local-a.db');
  dbBPath = join(dir, 'local-b.db');
  keysDir = join(dir, 'keys');
  tokenFile = join(dir, 'sync.token');
  await writeFile(tokenFile, TOKEN + '\n', { mode: 0o600 });
  remoteDb = await new LocalDb(':memory:').init();
  server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = {};
      for (const name of ['content-type', 'authorization', 'origin', 'content-length']) {
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      }
      const request = new Request(new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`), {
        method: req.method,
        headers,
        ...(body && body.length ? { body } : {})
      });
      const response = await handleMemorySyncRoute(request, {
        db: remoteDb,
        principal: ownerPrincipal({ collections: ['shared'] })
      });
      res.statusCode = response.status;
      for (const [name, value] of response.headers) res.setHeader(name, value);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'TEST_HARNESS_ERROR' }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  remoteUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  try { remoteDb.close(); } catch { /* already closed */ }
  await rm(dir, { recursive: true, force: true });
});

// Asynchronous spawn keeps this process's HTTP server responsive while the CLI runs.
const cli = (args, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--experimental-sqlite', CLI, ...args], {
    env: {
      ...process.env,
      SHARED_MEMORY_HOME: join(dir, 'home'),
      SHARED_MEMORY_KEY_PASSPHRASE: '',
      SHARED_MEMORY_SYNC_TOKEN: '',
      ...env
    }
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});

test('CLI sync pushes signed receipts, pulls them into a clean database and verify --strict passes; missing token exits 2 without leaking secrets', async () => {
  const owner = ownerPrincipal({ collections: ['shared'] });

  // Local A: create an ES256 key, save two signed facts, register the public key on the remote.
  const dbA = await openLocalDb(dbAPath);
  let key;
  try {
    key = await createLocalKey(dbA, { keysDir, label: 'fictional cli sync key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(dbA, { collection: 'shared', fact_id: 'sync.color', content: 'The fictional Aurora team color is orange.' }, owner, { signer });
    await setFactDirect(dbA, { collection: 'shared', fact_id: 'sync.drink', content: 'The fictional Aurora team drinks green tea.' }, owner, { signer });
    await registerOwnerKey(remoteDb, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional cli sync key' });
  } finally { dbA.close(); }

  // a) push with --token-file (file has a trailing newline and is trimmed).
  const push = await cli(['sync', '--db', dbAPath, '--collection', 'shared', '--remote', remoteUrl,
    '--direction', 'push', '--token-file', tokenFile, '--json']);
  assert.equal(push.status, 0, push.stderr);
  assert.equal(push.stdout.includes(TOKEN), false);
  assert.equal(push.stderr.includes(TOKEN), false);
  const pushed = JSON.parse(push.stdout);
  assert.equal(pushed.direction, 'push');
  assert.equal(pushed.collection, 'shared');
  assert.equal(pushed.sent, 2);
  assert.equal(pushed.remote.applied, 2);
  assert.equal(pushed.remote.skipped, 0);
  assert.equal(pushed.remote.conflicts, 0);

  const remoteRows = remoteDb.raw.prepare(
    "SELECT id FROM memory_facts WHERE owner_id='local-owner' AND collection_id='shared' AND deleted=0 ORDER BY id"
  ).all();
  assert.deepEqual(remoteRows.map(row => row.id), ['sync.color', 'sync.drink']);
  const remoteChain = await verifyCollectionChain(remoteDb, 'local-owner', 'shared');
  assert.equal(remoteChain.status, 'verified');
  assert.equal(remoteChain.verified_count, 2);

  // Default direction is both: pull then push. Replaying against A is idempotent.
  const both = await cli(['sync', '--db', dbAPath, '--collection', 'shared', '--remote', remoteUrl,
    '--token-file', tokenFile, '--json']);
  assert.equal(both.status, 0, both.stderr);
  const combined = JSON.parse(both.stdout);
  assert.equal(combined.pull.direction, 'pull');
  assert.equal(combined.push.direction, 'push');
  assert.equal(combined.pull.applied, 0);
  assert.equal(combined.pull.skipped, 2);
  assert.equal(combined.push.sent, 2);
  assert.equal(combined.push.remote.skipped, 2);

  // Local B starts clean with the owner's public key registered, then pulls using SHARED_MEMORY_SYNC_TOKEN.
  const dbB = await openLocalDb(dbBPath);
  try {
    await registerOwnerKey(dbB, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional cli sync key' });
  } finally { dbB.close(); }

  // b) pull with the token from the environment.
  const pull = await cli(['sync', '--db', dbBPath, '--collection', 'shared', '--remote', remoteUrl,
    '--direction', 'pull', '--json'], { SHARED_MEMORY_SYNC_TOKEN: TOKEN });
  assert.equal(pull.status, 0, pull.stderr);
  assert.equal(pull.stdout.includes(TOKEN), false);
  assert.equal(pull.stderr.includes(TOKEN), false);
  const pulled = JSON.parse(pull.stdout);
  assert.equal(pulled.direction, 'pull');
  assert.equal(pulled.applied, 2);
  assert.equal(pulled.skipped, 0);
  assert.equal(pulled.has_more, false);

  const verify = await cli(['verify', '--db', dbBPath, '--collection', 'shared', '--strict', '--json']);
  assert.equal(verify.status, 0, verify.stderr);
  const report = JSON.parse(verify.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.status, 'verified');
  assert.equal(report.collections[0].collection, 'shared');
  assert.equal(report.collections[0].verified_count, 2);
  assert.equal(report.collections[0].unsigned_count, 0);

  const dbBCheck = await openLocalDb(dbBPath);
  try {
    const facts = dbBCheck.raw.prepare(
      "SELECT f.id AS id, v.payload_json AS payload FROM memory_facts f JOIN memory_versions v ON v.fact_id=f.id AND v.collection_id=f.collection_id AND v.version=f.version WHERE f.collection_id='shared' ORDER BY f.id"
    ).all();
    assert.deepEqual(facts.map(row => row.id), ['sync.color', 'sync.drink']);
    assert.equal(JSON.parse(facts[0].payload).content, 'The fictional Aurora team color is orange.');
  } finally { dbBCheck.close(); }

  // c) missing token exits with code 2 and a clear message; a custom --token-env is named, never a secret.
  const missing = await cli(['sync', '--db', dbBPath, '--collection', 'shared', '--remote', remoteUrl, '--direction', 'pull', '--json']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /SHARED_MEMORY_SYNC_TOKEN/);
  assert.equal(missing.stdout.includes(TOKEN), false);
  assert.equal(missing.stderr.includes(TOKEN), false);

  const missingCustom = await cli(['sync', '--db', dbBPath, '--collection', 'shared', '--remote', remoteUrl,
    '--direction', 'pull', '--token-env', 'FICTIONAL_UNSET_SYNC_TOKEN']);
  assert.equal(missingCustom.status, 2);
  assert.match(missingCustom.stderr, /FICTIONAL_UNSET_SYNC_TOKEN/);
  assert.equal(missingCustom.stdout.includes(TOKEN), false);
  assert.equal(missingCustom.stderr.includes(TOKEN), false);

  const badDirection = await cli(['sync', '--db', dbBPath, '--remote', remoteUrl, '--direction', 'sideways', '--token-file', tokenFile]);
  assert.equal(badDirection.status, 2);
  assert.match(badDirection.stderr, /--direction/);

  const missingRemote = await cli(['sync', '--db', dbBPath, '--token-file', tokenFile]);
  assert.equal(missingRemote.status, 2);
  assert.match(missingRemote.stderr, /Usage: shared-memory sync/);
});

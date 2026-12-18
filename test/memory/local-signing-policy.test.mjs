/** D5(a) mandatory local signing, D6 env passphrase policy, R5 active-key revocation, A2/A3/A4/A7 visibility. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb, LOCAL_OWNER } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { listPending, approve, setFactDirect, reviseAndApprove, approveShown } from '../../local/review.mjs';
import { createLocalKey, loadLocalSigner, revokeLocalKey, verifyLocalDatabase } from '../../local/keys.mjs';
import { saveFactDirect, deleteFactDirect, purgeFactDirect, inboxApprove, inboxEdit, inboxApproveAll } from '../../local/studio/actions.mjs';
import { createLocalReviewApp } from '../../local/web-review.mjs';
import { runDoctor, doctorText } from '../../local/living.mjs';
import { healthModel } from '../../local/studio/read-model.mjs';
import { studio } from './studio-testkit.mjs';
import * as healthPage from '../../local/studio/pages/health.mjs';
import { publicKeyFingerprint, revokeOwnerKey } from '../../src/memory/attestation.mjs';
import { proposeFact, MemoryError } from '../../src/memory/ledger.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const owner = ownerPrincipal({ collections: ['shared'] });
const writer = assistantPrincipal({ client: 'policy-test', collections: ['shared'] });
const ORIGIN = 'http://127.0.0.1:43210';
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

let dir, db;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'signing-policy-')); db = await openLocalDb(join(dir, 'memory.db')); });
afterEach(async () => { try { db.close(); } catch { /* closed */ } await rm(dir, { recursive: true, force: true }); });

async function propose(database, id = 'pending.fact', content = 'Fictional pending fact.') {
  return proposeFact(database, writer, { collection: 'shared', fact_id: id, operation: 'put', expected_version: 0,
    content, source: 'fictional policy test', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
}
async function snapshot(database) {
  const tables = ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts',
    'memory_receipt_attestations', 'memory_purges', 'memory_purge_attestations'];
  const out = {};
  for (const t of tables) out[t] = (await database.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  return JSON.stringify(out);
}
const codeOf = error => error?.code ?? String(error);
const rejectsWith = (promise, code) => assert.rejects(promise, error => error?.code === code);

test('D5(a): a configured locked local key refuses CLI/review/Studio/web approval or purge before any mutation', async () => {
  const keysDir = join(dir, 'keys');
  // Existing unsigned fact created before the key exists, then a locked key is configured.
  assert.equal((await setFactDirect(db, { collection: 'shared', fact_id: 'existing.fact', content: 'Fictional existing fact.' }, owner)).version, 1);
  const locked = await createLocalKey(db, { keysDir, label: 'fictional locked key', passphrase: 'fictional correct passphrase' });

  let before = await snapshot(db);
  await rejectsWith(setFactDirect(db, { collection: 'shared', fact_id: 'cli.new', content: 'Fictional CLI fact.' }, owner, { keysDir }), 'PASSPHRASE_REQUIRED');
  assert.equal(await snapshot(db), before, 'setFactDirect refuses before proposing or writing');

  const p = await propose(db, 'pending.fact');
  const pending = (await listPending(db)).find(x => x.id === p.proposal_id);
  before = await snapshot(db);
  await rejectsWith(approve(db, pending, owner, { keysDir }), 'PASSPHRASE_REQUIRED');
  await rejectsWith(reviseAndApprove(db, pending, 'Fictional edited fact.', owner, { keysDir }), 'PASSPHRASE_REQUIRED');
  await rejectsWith(approveShown(db, [pending], owner, { keysDir }), 'PASSPHRASE_REQUIRED');
  assert.equal(await snapshot(db), before, 'review paths refuse before approval/receipt mutations');

  const save = await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'studio.new', content: 'Fictional studio fact.', expected_version: 0 }, { keysDir });
  assert.deepEqual({ ok: save.ok, code: save.code, status: save.status }, { ok: false, code: 'PASSPHRASE_REQUIRED', status: 409 });
  assert.equal(await snapshot(db), before, 'Studio save refuses before mutation');
  // Studio never accepts an explicit unsigned option.
  const forced = await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'studio.unsigned', content: 'Fictional forced fact.', expected_version: 0 }, { keysDir, unsigned: true });
  assert.equal(forced.code, 'PASSPHRASE_REQUIRED');
  assert.equal(await snapshot(db), before);

  const del = await deleteFactDirect(db, owner, { collection: 'shared', fact_id: 'existing.fact', expected_version: 1 }, { keysDir });
  assert.equal(del.code, 'PASSPHRASE_REQUIRED');
  const purge = await purgeFactDirect(db, owner, { collection: 'shared', fact_id: 'existing.fact', expected_version: 1, confirm: 'permanent' }, { keysDir });
  assert.equal(purge.code, 'PASSPHRASE_REQUIRED');
  const inbox = await inboxApprove(db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest }, { keysDir });
  assert.equal(inbox.code, 'PASSPHRASE_REQUIRED');
  const edit = await inboxEdit(db, owner, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, content: 'Fictional edit.' }, { keysDir });
  assert.equal(edit.code, 'PASSPHRASE_REQUIRED');
  const all = await inboxApproveAll(db, owner, { collection: 'shared', items: [`${p.proposal_id}:${p.digest}`] }, { keysDir });
  assert.equal(all.code, 'PASSPHRASE_REQUIRED');
  assert.equal(await snapshot(db), before, 'Studio actions refuse before any mutation');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purges').first()).n, 0, 'purge never ran');

  // Web review refuses with a safe message and writes nothing.
  const app = createLocalReviewApp(db, { origin: ORIGIN, collections: ['shared'], keysDir });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const html = await (await app(new Request(`${ORIGIN}/`, { headers: { cookie } }))).text();
  const value = name => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)[1];
  const res = await app(new Request(`${ORIGIN}/approve`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: value('csrf'), collection: 'shared', proposal_id: value('proposal_id'), expected_digest: value('expected_digest') }).toString() }));
  assert.equal(res.status, 303);
  assert.match(decodeURIComponent(res.headers.get('location')), /Signing is locked or unavailable for this session \(PASSPHRASE_REQUIRED\)/);
  assert.equal(await snapshot(db), before, 'web review refusal writes nothing');
  assert.equal(locked.encrypted, true);
});

test('D5(a): explicit review/CLI --unsigned traces the omission without changing receipt formats; no local key stays unsigned', async () => {
  const keysDir = join(dir, 'keys');
  await createLocalKey(db, { keysDir, label: 'fictional locked key', passphrase: 'fictional passphrase' });
  const p = await propose(db, 'unsigned.pending');
  const pending = (await listPending(db)).find(x => x.id === p.proposal_id);
  assert.equal(await approve(db, pending, owner, { keysDir, unsigned: true }), 'saved');
  const receipt = await db.prepare('SELECT * FROM memory_receipts WHERE proposal_id=?').bind(p.proposal_id).first();
  const approval = await db.prepare('SELECT * FROM memory_approvals WHERE proposal_id=?').bind(p.proposal_id).first();
  assert.equal(approval.approved_by, 'local-owner:review:unsigned', 'unsigned omission is traced in the approval linked by receipt');
  assert.equal(receipt.actor, 'connection:policy-test');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n, 0);

  const direct = await setFactDirect(db, { collection: 'shared', fact_id: 'unsigned.set', content: 'Fictional unsigned set.' }, owner, { keysDir, unsigned: true });
  assert.equal(direct.version, 1);
  const setReceipt = await db.prepare('SELECT * FROM memory_receipts WHERE fact_id=?').bind('unsigned.set').first();
  assert.equal(setReceipt.actor, 'connection:owner-cli:unsigned');
  assert.equal((await db.prepare('SELECT approved_by FROM memory_approvals WHERE id=?').bind(setReceipt.approval_id).first()).approved_by, 'local-owner:review:unsigned');
  const verdict = await verifyLocalDatabase(db, { collections: ['shared'] });
  assert.equal(verdict.status, 'unsigned');
  assert.equal(verdict.collections[0].unsigned_count, 2);

  // With no local signing key configured, the legacy unsigned flow is unchanged.
  const plain = await openLocalDb(join(dir, 'plain.db'));
  try {
    await setFactDirect(plain, { collection: 'shared', fact_id: 'legacy.unsigned', content: 'Fictional legacy unsigned.' }, owner, { keysDir: join(dir, 'no-keys') });
    assert.equal((await verifyLocalDatabase(plain, { collections: ['shared'] })).status, 'unsigned');
  } finally { plain.close(); }
});

test('R5: revoking the active key uses the next registered local key; with none usable the approval fails explicitly', async () => {
  const keysDir = join(dir, 'keys');
  const key1 = await createLocalKey(db, { keysDir, label: 'fictional key one' });
  const key2 = await createLocalKey(db, { keysDir, label: 'fictional key two' });
  assert.equal(key1.active, true); assert.equal(key2.active, false);
  await setFactDirect(db, { collection: 'shared', fact_id: 'before.revoke', content: 'Fictional before revoke.' }, owner, { keysDir });
  const first = await db.prepare('SELECT key_id FROM memory_receipt_attestations ORDER BY seq DESC LIMIT 1').first();
  assert.equal(first.key_id, key1.key_id);

  await revokeLocalKey(db, { keysDir, keyId: key1.key_id });
  await setFactDirect(db, { collection: 'shared', fact_id: 'after.revoke', content: 'Fictional after revoke.' }, owner, { keysDir });
  const second = await db.prepare("SELECT r.fact_id,a.key_id FROM memory_receipts r JOIN memory_receipt_attestations a ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id WHERE r.fact_id='after.revoke'").first();
  assert.equal(second.key_id, key2.key_id, 'approval after revoking active key is signed by the next key');
  assert.equal((await verifyLocalDatabase(db, { collections: ['shared'] })).status, 'verified');

  // If the active descriptor still points at a key revoked outside revokeLocalKey, resolveSigner still falls back to the next usable key.
  const db2 = await openLocalDb(join(dir, 'external.db'));
  const keysDir2 = join(dir, 'keys2');
  try {
    const a = await createLocalKey(db2, { keysDir: keysDir2, label: 'fictional external one' });
    const b = await createLocalKey(db2, { keysDir: keysDir2, label: 'fictional external two' });
    await setFactDirect(db2, { collection: 'shared', fact_id: 'first', content: 'Fictional first.' }, owner, { keysDir: keysDir2 });
    await revokeOwnerKey(db2, { owner_id: LOCAL_OWNER, subject: 'owner:test', scopes: ['memory:approve'], collections: ['shared'] }, { key_id: a.key_id });
    await setFactDirect(db2, { collection: 'shared', fact_id: 'second', content: 'Fictional second.' }, owner, { keysDir: keysDir2 });
    const row = await db2.prepare("SELECT a.key_id FROM memory_receipts r JOIN memory_receipt_attestations a ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id WHERE r.fact_id='second'").first();
    assert.equal(row.key_id, b.key_id);
  } finally { db2.close(); }

  // With only revoked keys, a configured key refuses instead of silently saving unsigned.
  const db3 = await openLocalDb(join(dir, 'only.db'));
  const keysDir3 = join(dir, 'keys3');
  try {
    const only = await createLocalKey(db3, { keysDir: keysDir3, label: 'fictional only key' });
    await setFactDirect(db3, { collection: 'shared', fact_id: 'signed', content: 'Fictional before only revoke.' }, owner, { keysDir: keysDir3 });
    await revokeLocalKey(db3, { keysDir: keysDir3, keyId: only.key_id });
    const before = await snapshot(db3);
    await rejectsWith(setFactDirect(db3, { collection: 'shared', fact_id: 'never', content: 'Fictional never written.' }, owner, { keysDir: keysDir3 }), 'KEY_REVOKED');
    assert.equal(await snapshot(db3), before, 'no unsigned fallback when the only key is revoked');
  } finally { db3.close(); }
});

test('A4: verified and not_checked signatures carry key id and full fingerprint; anchored stays false', async () => {
  const keysDir = join(dir, 'keys');
  const key = await createLocalKey(db, { keysDir, label: 'fictional fingerprint key' });
  const fingerprint = await publicKeyFingerprint(key.public_jwk);
  await setFactDirect(db, { collection: 'shared', fact_id: 'fp.fact', content: 'Fictional fingerprint fact.' }, owner, { keysDir });
  const call = async (context, name, args) => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)).result.structuredContent;
  const advisory = await call(createLocalContext(db, { client: 'fp-advisory', collections: ['shared'] }), 'get_fact', { collection: 'shared', id: 'fp.fact' });
  assert.equal(advisory.attestation.status, 'verified');
  assert.equal(advisory.trust.signature.status, 'verified');
  assert.equal(advisory.trust.signature.key_id, key.key_id);
  assert.equal(advisory.trust.signature.key_fingerprint, fingerprint);
  assert.equal(advisory.attestation.key_fingerprint, fingerprint);
  assert.equal(advisory.trust.anchored, false);
  assert.equal(advisory.trust.signature.anchored, false);
  const off = await call(createLocalContext(db, { client: 'fp-off', collections: ['shared'], attestationMode: 'off' }), 'get_fact', { collection: 'shared', id: 'fp.fact' });
  assert.equal(off.trust.signature.status, 'not_checked');
  assert.equal(off.trust.signature.key_id, key.key_id);
  assert.equal(off.trust.signature.key_fingerprint, fingerprint);
});

test('A7 + A-3: doctor and Studio Health show the mode and a single aggregate unsigned receipt count', async () => {
  // One legacy unsigned fact before any key, then one signed fact after creating a key.
  await setFactDirect(db, { collection: 'shared', fact_id: 'legacy.fact', content: 'Fictional legacy fact.' }, owner);
  const keysDir = join(dir, 'keys');
  await createLocalKey(db, { keysDir, label: 'fictional doctor key' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'signed.fact', content: 'Fictional signed fact.' }, owner, { keysDir });
  const reports = await runDoctor(db, owner, ['shared']);
  assert.deepEqual({ mode: reports[0].attestation.mode, unsigned: reports[0].attestation.unsigned_count, signed: reports[0].attestation.signed_count, total: reports[0].attestation.receipt_count },
    { mode: 'advisory', unsigned: 1, signed: 1, total: 2 });
  const text = doctorText(reports);
  assert.match(text, /attestation \(advisory\): 1 unsigned of 2 receipt\/purge event\(s\)/);
  assert.match(text, /unsigned breakdown: 0 observed signing failure\(s\), 0 intentional --unsigned, 1 legacy\/unknown\/crash/);
  
  const offReports = await runDoctor(db, owner, ['shared'], { attestationMode: 'off' });
  assert.equal(offReports[0].attestation.mode, 'off');
  const model = await healthModel(db, owner, { collection: 'shared' });
  assert.deepEqual({ mode: model.attestation.mode, unsigned: model.attestation.unsigned_count, signed: model.attestation.signed_count, total: model.attestation.receipt_count },
    { mode: 'advisory', unsigned: 1, signed: 1, total: 2 });

  const t = await studio({ pages: [healthPage] });
  try {
    await setFactDirect(t.db, { collection: 'shared', fact_id: 'health.legacy', content: 'Fictional health legacy.' }, owner);
    const tKeys = join(t.dir, 'keys');
    await createLocalKey(t.db, { keysDir: tKeys, label: 'fictional health key' });
    await setFactDirect(t.db, { collection: 'shared', fact_id: 'health.signed', content: 'Fictional health signed.' }, owner, { keysDir: tKeys });
    const html = await (await t.get('/health?collection=shared')).text();
    assert.match(html, /Attestation verification: advisory/);
    assert.match(html, /1 unsigned of 2 receipt\/purge event\(s\) \(1 signed/);
    assert.match(html, /Unsigned breakdown: 0 observed signing failure\(s\), 0 intentional CLI --unsigned, 1 legacy\/unknown/);
  } finally { await t.cleanup(); }
});

test('A2/A3: serve announces its effective mode and explicit off warning on stderr only; keys init mentions restart', async () => {
  const keysDir = join(dir, 'keys');
  const key = await createLocalKey(db, { keysDir, label: 'fictional serve key' });
  await setFactDirect(db, { collection: 'shared', fact_id: 'serve.signed', content: 'Fictional serve fact.' }, owner, { keysDir });
  db.close(); db = null;
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'serve.signed' } } }) + '\n';
  const baseEnv = { ...process.env, SHARED_MEMORY_HOME: dir };
  delete baseEnv.SHARED_MEMORY_ATTESTATION; delete baseEnv.SHARED_MEMORY_KEY_PASSPHRASE;
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'serve', '--db', join(dir, 'memory.db'), '--keys-dir', keysDir, ...args], {
    input, encoding: 'utf8', env: { ...baseEnv, ...extraEnv }
  });
  const normal = run([]);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stderr, /attestation mode: advisory \(default\)/);
  assert.doesNotMatch(normal.stdout, /attestation mode/);
  assert.equal(JSON.parse(normal.stdout).result.structuredContent.attestation.status, 'verified');
  const off = run(['--attestation', 'off']);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stderr, /attestation verification disabled by --attestation/);
  assert.match(off.stderr, /attestation mode: off \(--attestation\)/);
  assert.doesNotMatch(off.stdout, /attestation (mode|verification disabled)/);
  assert.equal(JSON.parse(off.stdout).result.structuredContent.attestation, undefined);
  const envOff = run([], { SHARED_MEMORY_ATTESTATION: 'off' });
  assert.equal(envOff.status, 0, envOff.stderr);
  assert.match(envOff.stderr, /attestation verification disabled by SHARED_MEMORY_ATTESTATION/);
  assert.doesNotMatch(envOff.stdout, /attestation (mode|verification disabled)/);

  const init = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', join(dir, 'fresh.db'), '--keys-dir', join(dir, 'fresh-keys'), 'keys', 'init', '--no-passphrase'], {
    encoding: 'utf8', env: baseEnv
  });
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stderr, /already running "serve" MCP clients must be restarted/);
  assert.ok(key.key_id);
});

// ---- PTY tests: hidden prompt, D6 env passphrase, D5(a) CLI refusal and --unsigned trace ----
const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
mode = sys.argv[1]
args = sys.argv[2:]
master, slave = pty.openpty()
proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def read_some(timeout):
    global out
    r, _, _ = select.select([master], [], [], timeout)
    if r:
        try: chunk = os.read(master, 4096)
        except OSError: return False
        if not chunk: return False
        out += chunk
    return True
def wait_for(needle, timeout=15):
    end = time.time() + timeout
    while needle not in out and time.time() < end:
        read_some(0.1)
    return needle in out
def wait_exit(timeout=15):
    end = time.time() + timeout
    while proc.poll() is None and time.time() < end:
        if not read_some(0.1): time.sleep(0.02)
    if proc.poll() is None:
        proc.kill(); proc.wait(); return 'timeout'
    end = time.time() + 1
    while time.time() < end:
        if not read_some(0.05): break
    return proc.returncode
if mode == 'empty_passphrase':
    assert wait_for(b'Key passphrase'), out
    os.write(master, b'\r')
    status = wait_exit()
elif mode == 'approve_unsigned':
    assert wait_for(b'pprove and save'), out
    os.write(master, b'a\r')
    status = wait_exit()
elif mode == 'env_ignored_empty':
    assert wait_for(b'Key passphrase'), out
    os.write(master, b'\r')
    status = wait_exit()
elif mode == 'env_allowed':
    status = wait_exit()
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

function ptyRun(mode, args, env) {
  const result = spawnSync('python3', ['-c', PTY_SCRIPT, mode, process.execPath, '--experimental-sqlite', CLI, ...args], {
    cwd: dir, encoding: 'utf8', env, timeout: 30000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}
function ptyEnv(extra = {}) {
  const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') };
  delete env.SHARED_MEMORY_KEY_PASSPHRASE; delete env.SHARED_MEMORY_ATTESTATION; delete env.SHARED_MEMORY_DB; delete env.SHARED_MEMORY_KEYS_DIR;
  return { ...env, ...extra };
}

test('D5(a)/PTY: review with a locked key refuses an empty passphrase and writes nothing; --unsigned saves with a trace', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const secret = 'fictional-review-secret-41c9';
  await createLocalKey(db, { keysDir, label: 'fictional review key', passphrase: secret });
  const p = await propose(db, 'pty.review');
  db.close(); db = null;

  const refused = ptyRun('empty_passphrase', ['--db', dbPath, '--keys-dir', keysDir, 'review'], ptyEnv());
  assert.notEqual(refused.status, 0);
  assert.notEqual(refused.status, 'timeout');
  assert.match(refused.output, /Key passphrase/);
  assert.match(refused.output, /PASSPHRASE_REQUIRED/);
  assert.doesNotMatch(refused.output, new RegExp(secret));
  assert.doesNotMatch(refused.output, /empty = save unsigned/);

  db = await openLocalDb(dbPath);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0, 'refused review saved no fact');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_approvals').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
  db.close(); db = null;

  const unsignedRun = ptyRun('approve_unsigned', ['--db', dbPath, '--keys-dir', keysDir, '--unsigned', 'review'], ptyEnv());
  assert.equal(unsignedRun.status, 0, unsignedRun.output);
  assert.match(unsignedRun.output, /intentionally unsigned \(--unsigned\)/);
  assert.match(unsignedRun.output, /\bsaved\b/);
  db = await openLocalDb(dbPath);
  const approval = await db.prepare('SELECT approved_by FROM memory_approvals WHERE proposal_id=?').bind(p.proposal_id).first();
  assert.equal(approval.approved_by, 'local-owner:review:unsigned');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 1);
});

test('D6/PTY: SHARED_MEMORY_KEY_PASSPHRASE is ignored without --allow-env-passphrase; accepted with a warning when allowed, never leaked', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const secret = 'fictional-env-secret-7b2e';
  await createLocalKey(db, { keysDir, label: 'fictional env key', passphrase: secret });
  db.close(); db = null;

  const ignored = ptyRun('env_ignored_empty', ['--db', dbPath, '--keys-dir', keysDir, 'set', 'env.fact', 'Fictional env fact.'], ptyEnv({ SHARED_MEMORY_KEY_PASSPHRASE: secret }));
  assert.notEqual(ignored.status, 0);
  assert.notEqual(ignored.status, 'timeout');
  assert.match(ignored.output, /SHARED_MEMORY_KEY_PASSPHRASE is ignored without --allow-env-passphrase/);
  assert.match(ignored.output, /Key passphrase/);
  assert.doesNotMatch(ignored.output, new RegExp(secret), 'env passphrase value must never be printed');

  db = await openLocalDb(dbPath);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0, 'ignored env passphrase did not unlock or save');
  db.close(); db = null;

  const allowed = ptyRun('env_allowed', ['--db', dbPath, '--keys-dir', keysDir, '--allow-env-passphrase', 'set', 'env.fact', 'Fictional env fact.'], ptyEnv({ SHARED_MEMORY_KEY_PASSPHRASE: secret }));
  assert.equal(allowed.status, 0, allowed.output);
  assert.match(allowed.output, /SHARED_MEMORY_KEY_PASSPHRASE is deprecated/);
  assert.match(allowed.output, /saved env\.fact/);
  assert.doesNotMatch(allowed.output, new RegExp(secret), 'secret must not appear in stdout/stderr');
  db = await openLocalDb(dbPath);
  const fact = await db.prepare("SELECT a.key_id FROM memory_receipts r JOIN memory_receipt_attestations a ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id WHERE r.fact_id='env.fact'").first();
  assert.ok(fact?.key_id, 'allowed env passphrase signed the receipt');
  const listed = await db.prepare('SELECT COUNT(*) AS n FROM memory_attestation_keys').first();
  assert.equal(listed.n, 1);
});

test('B4/D10: post-commit failure is honest, not pending, not auto-signed; purge retry preserved; durable separate counts after reopen', async () => {
  const keysDir = join(dir, 'keys');
  const key = await createLocalKey(db, { keysDir, label: 'fictional flaky key' });
  const real = await loadLocalSigner({ keysDir });
  let fail = true;
  const flaky = { key_id: key.key_id, alg: 'ES256', sign: async hash => { if (fail) throw new MemoryError('SIGNING_FAILED'); return real.sign(hash); } };

  const p = await propose(db, 'flaky.fact');
  const pending = (await listPending(db)).find(x => x.id === p.proposal_id);
  const thrown = await approve(db, pending, owner, { signer: flaky }).then(() => null, error => error);
  assert.equal(thrown?.code, 'SIGNING_FAILED');
  assert.ok(thrown?.saved, 'error carries the saved marker for an honest CLI/API report');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_receipts WHERE fact_id='flaky.fact'").first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_versions WHERE fact_id='flaky.fact'").first()).n, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n, 0);

  // B4/D10: the committed record is no longer pending and a stale proposal object is not re-signed.
  assert.equal((await listPending(db)).length, 0, 'post-commit record is not a pending proposal');
  fail = false;
  assert.match(await approve(db, pending, owner, { signer: flaky }), /skipped/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n, 0, 'no auto-sign or stale-object signing');

  // Studio post-commit failure: honest message, content preserved once, no duplicate.
  await setFactDirect(db, { collection: 'shared', fact_id: 'purge.flaky', content: 'Fictional purge flaky.' }, owner, { signer: real });
  const studioFlaky = { key_id: key.key_id, alg: 'ES256', sign: async () => { throw new MemoryError('SIGNING_FAILED'); } };
  const saved = await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'studio.flaky', content: 'Fictional studio flaky.', expected_version: 0 }, { signer: studioFlaky });
  assert.equal(saved.code, 'SIGNING_FAILED_AFTER_COMMIT');
  assert.equal(saved.status, 500);
  assert.match(saved.message, /saved.*unsigned.*not a pending proposal/i);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_receipts WHERE fact_id='studio.flaky'").first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_versions WHERE fact_id='studio.flaky'").first()).n, 1);

  // Purge post-commit failure, then retry with a working signer (purge retry is preserved).
  let failPurge = true;
  const purgeSigner = { key_id: key.key_id, alg: 'ES256', sign: async hash => { if (failPurge) throw new MemoryError('SIGNING_FAILED'); return real.sign(hash); } };
  const base = { collection: 'shared', fact_id: 'purge.flaky', expected_version: 1, confirm: 'permanent' };
  const first = await purgeFactDirect(db, owner, base, { signer: purgeSigner });
  assert.equal(first.code, 'SIGNING_FAILED_AFTER_COMMIT');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_purges WHERE fact_id='purge.flaky'").first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_purge_attestations WHERE fact_id='purge.flaky'").first()).n, 0);
  failPurge = false;
  const retried = await purgeFactDirect(db, owner, base, { signer: purgeSigner });
  assert.equal(retried.ok, true);
  assert.equal(retried.already_purged, true);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_purges WHERE fact_id='purge.flaky'").first()).n, 1, 'retry does not duplicate the purge');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_purge_attestations WHERE fact_id='purge.flaky'").first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_local_signing_failures WHERE kind='purge' AND reference='purge.flaky'").first()).n, 1, 'purge failure trace is preserved');

  // One intentional --unsigned, one legacy unsigned without keysDir, then reopen the DB.
  await setFactDirect(db, { collection: 'shared', fact_id: 'voluntary.fact', content: 'Fictional voluntary unsigned.' }, owner, { keysDir, unsigned: true });
  await setFactDirect(db, { collection: 'shared', fact_id: 'legacy.fact', content: 'Fictional legacy unsigned.' }, owner);
  db.close(); db = null;
  db = await openLocalDb(join(dir, 'memory.db'));
  const reports = await runDoctor(db, owner, ['shared']);
  const a = reports[0].attestation;
  assert.deepEqual({
    unsigned: a.unsigned_count, signed: a.signed_count, total: a.receipt_count,
    observed: a.unsigned_observed_failure_count, voluntary: a.unsigned_voluntary_count, unknown: a.unsigned_legacy_unknown_count
  }, { unsigned: 4, signed: 2, total: 6, observed: 2, voluntary: 1, unknown: 1 });
  const text = doctorText(reports);
  assert.match(text, /unsigned breakdown: 2 observed signing failure\(s\), 1 intentional --unsigned, 1 legacy\/unknown\/crash/);
  const reopenedModel = await healthModel(db, owner, { collection: 'shared' });
  assert.deepEqual({
    observed: reopenedModel.attestation.unsigned_observed_failure_count,
    voluntary: reopenedModel.attestation.unsigned_voluntary_count,
    unknown: reopenedModel.attestation.unsigned_legacy_unknown_count
  }, { observed: 2, voluntary: 1, unknown: 1 });
});

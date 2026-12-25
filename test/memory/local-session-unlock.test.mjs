/** B1/B2/B3/D9: terminal-only --unsigned, hidden unlock for ui/review --web, real PTY/HTTP, minimal child env, fake browser/editor. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, chmod, readFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalKey, revokeLocalKey } from '../../local/keys.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { editWithEditor } from '../../local/review.mjs';
import { minimalBrowserEnvironment } from '../../local/web-security.mjs';
import { fictionalDemoProposal } from '../../local/config.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const ORIGIN = 'http://127.0.0.1:43210';
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

let dir, db;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'session-unlock-')); db = await openLocalDb(join(dir, 'memory.db')); });
afterEach(async () => { try { db.close(); } catch { /* closed */ } await rm(dir, { recursive: true, force: true }); });

const writer = assistantPrincipal({ client: 'session-unlock-test', collections: ['shared'] });
async function propose(database, id = 'pending.fact') {
  return proposeFact(database, writer, { collection: 'shared', fact_id: id, operation: 'put', expected_version: 0,
    content: 'Fictional pending fact for session unlock.', source: 'fictional session test', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
}
const cleanEnv = extra => {
  const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), ...extra };
  delete env.SHARED_MEMORY_ATTESTATION; delete env.SHARED_MEMORY_DB; delete env.SHARED_MEMORY_KEYS_DIR;
  if (!('SHARED_MEMORY_KEY_PASSPHRASE' in extra)) delete env.SHARED_MEMORY_KEY_PASSPHRASE;
  for (const key of Object.keys(extra)) if (extra[key] === undefined) delete env[key];
  return env;
};

function http(origin, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const allHeaders = { ...headers };
    if (body !== undefined) {
      allHeaders['content-type'] = 'application/x-www-form-urlencoded';
      allHeaders['content-length'] = Buffer.byteLength(body);
    }
    const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: allHeaders }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
const hidden = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)?.[1];
const form = fields => new URLSearchParams(fields).toString();

const PTY_SERVER = String.raw`
import json, os, pty, re, select, subprocess, sys, time
mode = sys.argv[1]
secret = os.environ.pop('PTY_TEST_SECRET', '')
master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def read_some(timeout=0.1):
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
        if proc.poll() is not None and not read_some(0.05): break
        read_some(0.1)
    return bool(re.search(pattern, out))
prompt = True
if mode == 'prompt_unlock':
    prompt = wait_for(rb'Key passphrase')
    if prompt: os.write(master, secret.encode() + b'\r')
elif mode == 'prompt_cancel':
    prompt = wait_for(rb'Key passphrase')
    if prompt: os.write(master, b'\r')
wait_for(rb'http://127\.0\.0\.1:\d+/open/[A-Za-z0-9_-]+')
match = re.search(rb'http://127\.0\.0\.1:\d+/open/[A-Za-z0-9_-]+', out)
print(json.dumps({'prompt': prompt, 'openUrl': match.group(0).decode() if match else None, 'output': out.decode('utf8', 'replace')}), flush=True)
for line in sys.stdin:
    cmd = line.strip()
    if cmd == 'stop':
        if mode == 'demo':
            try: proc.wait(timeout=3)
            except subprocess.TimeoutExpired: pass
        while read_some(0.05): pass
        print(json.dumps({'finalStatus': proc.poll(), 'output': out.decode('utf8', 'replace')}), flush=True)
        if proc.poll() is None:
            proc.terminate()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: proc.kill(); proc.wait()
        break
`;

function startPty(mode, args, { env, secret = '' } = {}) {
  const child = spawn('python3', ['-c', PTY_SERVER, mode, process.execPath, '--experimental-sqlite', CLI, ...args], {
    cwd: dir, env: { ...env, PTY_TEST_SECRET: secret }, stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '', stderr = '';
  const lines = [], waiters = [];
  const deliver = () => {
    for (let at; (at = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      lines.push(line);
    }
    while (waiters.length && lines.length) waiters.shift()(lines.shift());
  };
  const done = new Promise(resolve => { child.on('close', resolve); });
  child.stdout.on('data', chunk => { buffer += chunk; deliver(); });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const nextLine = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PTY helper timed out; stderr=${stderr}`)), 30000);
    waiters.push(value => { clearTimeout(timer); resolve(value); });
    done.then(() => {
      if (lines.length) return;
      clearTimeout(timer);
      reject(new Error(`PTY helper exited without a line; stderr=${stderr}`));
    });
  });
  return {
    async info() { return JSON.parse(await nextLine()); },
    async stop() { child.stdin.write('stop\n'); const out = JSON.parse(await nextLine()); await done; return out; },
    async kill() { try { child.kill('SIGKILL'); } catch { /* done */ } await done; }
  };
}

test('ui --demo rejects database or keystore overrides before opening anything', () => {
  for (const arg of ['--db', '--keys-dir']) {
    const res = spawnSync(process.execPath, [CLI, 'ui', '--demo', arg, join(dir, 'not-used')], {
      encoding: 'utf8', env: cleanEnv({})
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no database, keystore or other overrides/);
  }
});

test('ui --demo ignores inherited strict, Ollama and a separate fictional keystore', { skip: !hasPython, timeout: 35000 }, async () => {
  const outsideKeys = join(dir, 'outside-keys');
  await createLocalKey(db, { keysDir: outsideKeys, passphrase: 'fixture-only-not-a-real-passphrase' });
  const outsideEntries = await readdir(outsideKeys);
  const env = { ...cleanEnv({}), TMPDIR: dir, SHARED_MEMORY_DB: db.path, SHARED_MEMORY_KEYS_DIR: outsideKeys,
    SHARED_MEMORY_ATTESTATION: 'strict', SHARED_MEMORY_OLLAMA_MODEL: 'fictional-model',
    SHARED_MEMORY_OLLAMA_HOST: 'https://fixture.invalid' };
  const child = startPty('demo', ['ui', '--demo', '--no-open'], { env });
  let closed = false, stopped = false;
  try {
    const info = await child.info();
    assert.ok(info.openUrl, 'no unlock or Ollama config is needed to start demo');
    assert.doesNotMatch(info.output, /Key passphrase|fixture\.invalid/);
    const origin = new URL(info.openUrl).origin;
    const boot = await http(origin, info.openUrl);
    const cookie = boot.headers['set-cookie'][0].split(';')[0];
    const page = await http(origin, '/start', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(page.text, /Isolated fictional demo/);
    assert.match(page.text, /start-demo-proposal/);
    assert.doesNotMatch(page.text, /start-cfg-|outside-keys|fixture\.invalid/);
    const entries = (await readdir(dir)).filter(name => name.startsWith('shared-memory-demo-'));
    assert.equal(entries.length, 1);
    const demoDir = join(dir, entries[0]), demoDb = join(demoDir, 'memory.db'), demoKeys = join(demoDir, 'keys');
    assert.ok(page.text.includes(demoDb));
    assert.ok(page.text.includes(demoKeys));
    assert.deepEqual(await readdir(demoKeys), []);
    const sent = spawnSync('/bin/sh', ['-c', fictionalDemoProposal(demoDb, demoKeys)], { encoding: 'utf8', env });
    assert.equal(sent.status, 0, sent.stderr);
    const proposal = JSON.parse(sent.stdout).result.structuredContent;
    assert.equal(proposal.status, 'pending');
    const inboxPage = await http(origin, '/inbox', { headers: { cookie } });
    assert.ok(inboxPage.text.includes(proposal.digest));
    const csrf = hidden(inboxPage.text, 'csrf');
    assert.ok(csrf);
    const headers = { cookie, origin };
    const approved = await http(origin, '/inbox/approve', { method: 'POST', headers,
      body: form({ csrf, collection: 'shared', proposal_id: proposal.proposal_id, expected_digest: proposal.digest }) });
    assert.equal(approved.status, 303);
    const inspected = await http(origin, '/inspector', { method: 'POST', headers,
      body: form({ csrf, collection: 'shared', mode: 'lexical', q: 'onboarding.preference' }) });
    assert.equal(inspected.status, 200);
    assert.match(inspected.text, /In the fictional demo, I prefer morning training\./);
    const close = await http(origin, '/close', { method: 'POST', headers, body: form({ csrf }) });
    closed = close.status === 200;
    assert.equal(close.status, 200);
    const final = await child.stop();
    stopped = true;
    assert.equal(final.finalStatus, 0);
    await assert.rejects(() => stat(demoDir), { code: 'ENOENT' });
    assert.deepEqual(await readdir(outsideKeys), outsideEntries);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_proposals').first()).n, 0);
  } finally { if (!stopped) { if (closed) await child.stop(); else await child.kill(); } }
});

test('B1: review --web --unsigned is rejected before opening the DB or web server; web API has no unsigned bypass', async () => {
  const dbPath = join(dir, 'not-opened.db'), keysDir = join(dir, 'keys');
  const res = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', dbPath, '--keys-dir', keysDir, 'review', '--web', '--unsigned'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: undefined })
  });
  // The project requires a recent Node; run without --experimental-sqlite on current Node if unsupported flag is harmless.
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /--unsigned is only accepted by terminal review, set, confirm and purge/);
  assert.equal(res.stdout, '');
  await assert.rejects(stat(dbPath), /ENOENT/, 'database is not created before the --unsigned/--web validation');
  const reversed = spawnSync(process.execPath, [CLI, '--db', dbPath, '--keys-dir', keysDir, '--unsigned', '--web', 'review'], { encoding: 'utf8', env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: undefined }) });
  assert.equal(reversed.status, 2);
  assert.equal(reversed.stdout, '');
  const uiUnsigned = spawnSync(process.execPath, [CLI, '--db', dbPath, 'ui', '--unsigned'], { encoding: 'utf8', env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: undefined }) });
  assert.equal(uiUnsigned.status, 2);
  await assert.rejects(stat(dbPath), /ENOENT/);
});

test('B1: even an explicit unknown allowUnsigned option cannot make the web review API save unsigned', async () => {
  await createLocalKey(db, { keysDir: join(dir, 'keys'), label: 'fictional locked key', passphrase: 'fictional passphrase' });
  const p = await propose(db, 'web.api.unsigned');
  const { createLocalReviewApp } = await import('../../local/web-review.mjs');
  const app = createLocalReviewApp(db, { origin: ORIGIN, collections: ['shared'], keysDir: join(dir, 'keys'), allowUnsigned: true });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const html = await (await app(new Request(`${ORIGIN}/`, { headers: { cookie } }))).text();
  const res = await app(new Request(`${ORIGIN}/approve`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ csrf: hidden(html, 'csrf'), collection: 'shared', proposal_id: hidden(html, 'proposal_id'), expected_digest: hidden(html, 'expected_digest') }) }));
  assert.equal(res.status, 303);
  assert.match(decodeURIComponent(res.headers.get('location')), /Signing is locked or unavailable for this session \(PASSPHRASE_REQUIRED\)/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0);
  assert.equal((await db.prepare("SELECT status FROM memory_proposals WHERE id=?").bind(p.proposal_id).first()).status, 'pending');
});

test('D9/B2/B3/PTY+HTTP: ui prompts hidden in the terminal, signs via in-memory signer, checks revocation in session and leaks no secret to browser', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const secret = 'fictional-ui-secret-5d1a';
  const key = await createLocalKey(db, { keysDir, label: 'fictional ui key', passphrase: secret });
  db.close(); db = null;

  const fakebin = join(dir, 'fakebin');
  const browserEnvFile = join(dir, 'browser-env.txt');
  await import('node:fs/promises').then(m => m.mkdir(fakebin, { recursive: true }));
  const fakeBrowser = `#!/bin/sh\n/usr/bin/env > '${browserEnvFile}'\n`;
  for (const name of ['open', 'xdg-open']) {
    const file = join(fakebin, name);
    await writeFile(file, fakeBrowser, { mode: 0o755 });
    await chmod(file, 0o755);
  }
  const env = cleanEnv({ PATH: `${fakebin}:${process.env.PATH}`, SHARED_MEMORY_KEY_PASSPHRASE: secret });
  const pty = startPty('prompt_unlock', ['--db', dbPath, '--keys-dir', keysDir, 'ui'], { env, secret });
  let info;
  try {
    info = await pty.info();
    assert.equal(info.prompt, true, info.output);
    assert.ok(info.openUrl, info.output);
    assert.match(info.output, /Key passphrase/);
    assert.match(info.output, /SHARED_MEMORY_KEY_PASSPHRASE is ignored without --allow-env-passphrase/);
    assert.doesNotMatch(info.output, new RegExp(secret), 'passphrase must never be echoed or logged');

    const openUrl = new URL(info.openUrl), origin = openUrl.origin;
    const open = await http(origin, openUrl.pathname);
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await http(origin, '/', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, new RegExp(secret));
    const csrf = hidden(page.text, 'csrf');
    const saved = await http(origin, '/library/save', {
      method: 'POST', headers: { cookie, origin }, body: form({ csrf, collection: 'shared', fact_id: 'session.signed', expected_version: '0', content: 'Fictional session signed fact.', source: 'session test' })
    });
    assert.equal(saved.status, 303, saved.text);
    const verifyDb = await openLocalDb(dbPath);
    try {
      const row = await verifyDb.prepare(`SELECT r.request_id,a.key_id FROM memory_receipts r
        JOIN memory_receipt_attestations a ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
        WHERE r.fact_id='session.signed'`).first();
      assert.equal(row?.key_id, key.key_id, 'HTTP save was signed with the in-memory signer');
      // D9: revoking the session key in the DB is detected by the running Studio session.
      await revokeLocalKey(verifyDb, { keysDir, keyId: key.key_id });
      const dbSnap = JSON.stringify((await verifyDb.prepare("SELECT id,version,deleted FROM memory_facts WHERE id='session.signed'").all()).results);
      const blocked = await http(origin, '/library/save', {
        method: 'POST', headers: { cookie, origin }, body: form({ csrf, collection: 'shared', fact_id: 'session.blocked', expected_version: '0', content: 'Fictional blocked fact.', source: 'session test' })
      });
      assert.equal(blocked.status, 409);
      assert.match(blocked.text, /revoked/i);
      assert.equal((await verifyDb.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE id='session.blocked'").first()).n, 0, 'no unsigned or signed write after in-session revocation');
      assert.equal(JSON.stringify((await verifyDb.prepare("SELECT id,version,deleted FROM memory_facts WHERE id='session.signed'").all()).results), dbSnap);
    } finally { verifyDb.close(); }

    // B3: the fake browser received a minimal environment without the passphrase.
    let browserEnv = '';
    for (let i = 0; i < 80 && browserEnv === ''; i++) {
      try { browserEnv = await readFile(browserEnvFile, 'utf8'); } catch { /* not created yet */ }
      if (browserEnv === '') await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(browserEnv !== '', 'fake browser was launched');
    assert.doesNotMatch(browserEnv, new RegExp(secret));
    assert.doesNotMatch(browserEnv, /SHARED_MEMORY_KEY_PASSPHRASE/);
    assert.match(browserEnv, /^PATH=/m);
    assert.match(browserEnv, /^HOME=/m);
  } finally {
    const final = await pty.stop();
    assert.doesNotMatch(final.output, new RegExp(secret));
  }
  assert.ok(stat); // keep import used on platforms where the test body is skipped
});

test('B2/D9/PTY+HTTP: cancelling the unlock prompt allows safe reading on review --web, refuses saves honestly and never falls back unsigned', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const secret = 'fictional-cancel-secret-8e2f';
  await createLocalKey(db, { keysDir, label: 'fictional locked key', passphrase: secret });
  const p = await propose(db, 'cancel.fact');
  db.close(); db = null;

  const pty = startPty('prompt_cancel', ['--db', dbPath, '--keys-dir', keysDir, 'review', '--web', '--no-open'], { env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: undefined }) });
  try {
    const info = await pty.info();
    assert.equal(info.prompt, true, info.output);
    assert.ok(info.openUrl, info.output);
    assert.match(info.output, /Signing is locked \(PASSPHRASE_REQUIRED\)/);
    const openUrl = new URL(info.openUrl), origin = openUrl.origin;
    const open = await http(origin, openUrl.pathname);
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await http(origin, '/', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(page.text, /Read-only session/);
    assert.match(page.text, /Signing is locked/);
    assert.match(page.text, /cancel\.fact/, 'reading pending proposals is still allowed');
    const csrf = hidden(page.text, 'csrf'), proposalId = hidden(page.text, 'proposal_id'), digest = hidden(page.text, 'expected_digest');
    const approved = await http(origin, '/approve', { method: 'POST', headers: { cookie, origin }, body: form({ csrf, collection: 'shared', proposal_id: proposalId, expected_digest: digest }) });
    assert.equal(approved.status, 303);
    const msg = decodeURIComponent(approved.headers.location);
    assert.match(msg, /Signing is locked or unavailable for this session \(PASSPHRASE_REQUIRED\)/);
    assert.match(msg, /nothing was changed/);
    const checkDb = await openLocalDb(dbPath);
    try {
      assert.equal((await checkDb.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0, 'no unsigned fallback save');
      assert.equal((await checkDb.prepare("SELECT status FROM memory_proposals WHERE id=?").bind(p.proposal_id).first()).status, 'pending');
      assert.equal((await checkDb.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
      assert.equal((await checkDb.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first()).n, 0);
    } finally { checkDb.close(); }
  } finally {
    const final = await pty.stop();
    assert.doesNotMatch(final.output, new RegExp(secret));
  }
});

test('B3: browser minimal environment and external editor strip passphrases and sync tokens while keeping user environment', async () => {
  const browserEnv = minimalBrowserEnvironment({ PATH: '/bin', HOME: '/home/fictional', LANG: 'en_US.UTF-8', DISPLAY: ':0',
    SHARED_MEMORY_KEY_PASSPHRASE: 'fictional-browser-secret', SHARED_MEMORY_SYNC_TOKEN: 'fictional-sync-secret', RANDOM_EXTRA: 'not-forwarded' });
  assert.deepEqual(browserEnv, { PATH: '/bin', HOME: '/home/fictional', LANG: 'en_US.UTF-8', DISPLAY: ':0' });

  const envFile = join(dir, 'editor-env.txt');
  const editor = join(dir, 'fake-editor.sh');
  await writeFile(editor, `#!/bin/sh\n/usr/bin/env > '${envFile}'\nprintf 'Edited fictional text' > "$1"\n`, { mode: 0o755 });
  await chmod(editor, 0o755);
  const prev = { pass: process.env.SHARED_MEMORY_KEY_PASSPHRASE, token: process.env.SHARED_MEMORY_SYNC_TOKEN, keep: process.env.FICTIONAL_EDITOR_KEEP };
  process.env.SHARED_MEMORY_KEY_PASSPHRASE = 'fictional-editor-secret';
  process.env.SHARED_MEMORY_SYNC_TOKEN = 'fictional-editor-token';
  process.env.FICTIONAL_EDITOR_KEEP = 'keep-this-value';
  try {
    const edited = await editWithEditor('Original fictional text', { editor });
    assert.equal(edited, 'Edited fictional text');
  } finally {
    for (const [key, value] of [['SHARED_MEMORY_KEY_PASSPHRASE', prev.pass], ['SHARED_MEMORY_SYNC_TOKEN', prev.token], ['FICTIONAL_EDITOR_KEEP', prev.keep]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const raw = await readFile(envFile, 'utf8');
  assert.doesNotMatch(raw, /fictional-editor-secret/);
  assert.doesNotMatch(raw, /fictional-editor-token/);
  assert.doesNotMatch(raw, /SHARED_MEMORY_KEY_PASSPHRASE/);
  assert.doesNotMatch(raw, /SHARED_MEMORY_SYNC_TOKEN/);
  assert.match(raw, /^FICTIONAL_EDITOR_KEEP=keep-this-value$/m);
});

test('D9/B2/PTY+HTTP: review --web unlocks an encrypted key with the hidden terminal prompt and signs the approval', { skip: !hasPython }, async () => {
  const dbPath = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
  const secret = 'fictional-webreview-secret-3a7c';
  const key = await createLocalKey(db, { keysDir, label: 'fictional web key', passphrase: secret });
  await propose(db, 'web.unlocked');
  db.close(); db = null;

  const pty = startPty('prompt_unlock', ['--db', dbPath, '--keys-dir', keysDir, 'review', '--web', '--no-open'], { env: cleanEnv({ SHARED_MEMORY_KEY_PASSPHRASE: undefined }), secret });
  try {
    const info = await pty.info();
    assert.equal(info.prompt, true, info.output);
    assert.ok(info.openUrl, info.output);
    assert.doesNotMatch(info.output, new RegExp(secret));
    const openUrl = new URL(info.openUrl), origin = openUrl.origin;
    const open = await http(origin, openUrl.pathname);
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await http(origin, '/', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /Read-only session/);
    const res = await http(origin, '/approve', { method: 'POST', headers: { cookie, origin },
      body: form({ csrf: hidden(page.text, 'csrf'), collection: 'shared', proposal_id: hidden(page.text, 'proposal_id'), expected_digest: hidden(page.text, 'expected_digest') }) });
    assert.equal(res.status, 303);
    assert.match(decodeURIComponent(res.headers.location), /saved/);
    const checkDb = await openLocalDb(dbPath);
    try {
      const row = await checkDb.prepare(`SELECT a.key_id FROM memory_receipts r
        JOIN memory_receipt_attestations a ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
        WHERE r.fact_id='web.unlocked'`).first();
      assert.equal(row?.key_id, key.key_id);
    } finally { checkDb.close(); }
  } finally {
    const final = await pty.stop();
    assert.doesNotMatch(final.output, new RegExp(secret));
  }
});

test('D9: the native Studio helper has no TTY; with an encrypted key it starts read-only safely with an honest notice and refuses writes', async () => {
  const entry = fileURLToPath(new URL('../../scripts/macos/studio-entrypoint.mjs', import.meta.url));
  const testDb = join(dir, 'fictional-unlock.db');
  const keysDir = join(dir, 'keys');
  const secret = 'fictional-native-secret-6c4b';
  const testDbHandle = await openLocalDb(testDb);
  const key = await createLocalKey(testDbHandle, { keysDir, label: 'fictional native key', passphrase: secret });
  await propose(testDbHandle, 'native.fact');
  testDbHandle.close(); db.close(); db = null;
  const child = spawn(process.execPath, ['--experimental-sqlite', entry, '--test-db', testDb], {
    env: cleanEnv({ SHARED_MEMORY_HOME: dir, SHARED_MEMORY_KEY_PASSPHRASE: secret, SHARED_MEMORY_KEYS_DIR: undefined }), stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const deadline = Date.now() + 8000;
    while (!/\n/.test(stdout)) {
      if (child.exitCode !== null) throw new Error(`helper exited early: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`helper handshake timeout: ${stdout} ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const started = JSON.parse(stdout.split('\n')[0]);
    assert.ok(started.origin && started.openUrl);
    const openUrl = new URL(started.openUrl), origin = openUrl.origin;
    const open = await http(origin, openUrl.pathname);
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await http(origin, '/library', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(page.text, /Read-only session/);
    assert.match(page.text, /Signing is locked/);
    assert.doesNotMatch(page.text, new RegExp(secret));
    const csrf = hidden(page.text, 'csrf');
    assert.ok(csrf);
    const saved = await http(origin, '/library/save', { method: 'POST', headers: { cookie, origin },
      body: form({ csrf, collection: 'shared', fact_id: 'native.blocked', expected_version: '0', content: 'Fictional native blocked.', source: 'native test' }) });
    assert.equal(saved.status, 409);
    assert.match(saved.text, /Signing is locked for this session/);
    assert.doesNotMatch(saved.text, new RegExp(secret));
  } finally {
    child.stdin.end();
    await new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* done */ } resolve(); }, 3000); });
  }
  const checkDb = await openLocalDb(testDb);
  try {
    assert.equal((await checkDb.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 0, 'no fact written by the read-only native session');
    assert.equal((await checkDb.prepare('SELECT COUNT(*) AS n FROM memory_receipts').first()).n, 0);
    assert.ok(key.key_id);
  } finally { checkDb.close(); }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { RUNTIME_FILES } from '../../scripts/build-macos-app.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { reject } from '../../local/review.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const launcher = join(root, 'scripts/linux/launcher.mjs');
const bootstrapPattern = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/open\/[A-Za-z0-9_-]+$/;
const http = (url, options) => fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'manual', ...options });

async function assertClosed(origin) {
  const { hostname, port } = new URL(origin);
  const socket = createConnection({ host: hostname, port: Number(port) });
  try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }); }
  finally { socket.destroy(); }
}

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fictional-linux-launcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const browser of ['xdg-open', 'open']) {
    await writeFile(join(dir, browser), '#!/bin/sh\n: > "$0.invoked"\n', { mode: 0o755 });
  }
  return dir;
}

async function stageBundle(dir) {
  const installed = join(dir, 'opt with spaces', 'memory-studio', 'launcher.mjs');
  await Promise.all(RUNTIME_FILES.map(async file => {
    const to = join(dirname(installed), 'runtime', file);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(root, file), to);
  }));
  await copyFile(launcher, installed);
  return installed;
}

function start(t, dir, script, extra = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
    cwd: dir, env: { HOME: dir, PATH: dir, SHARED_MEMORY_HOME: dir, ...extra },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const cleanup = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  t.after(cleanup);
  return {
    child, closed,
    line: async () => {
      const { done, value } = await lines.next();
      assert.equal(done, false, 'child closed before writing a protocol line');
      return value;
    },
    output: () => ({ stdout, stderr }),
    cleanup
  };
}

async function boot(app) {
  const url = await app.line();
  assert.ok(bootstrapPattern.test(url), 'first line is the private loopback bootstrap URL');
  const origin = new URL(url).origin;
  assert.equal((await http(origin)).status, 403, 'no anonymous access');
  const response = await http(url);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/');
  const cookie = response.headers.get('set-cookie');
  assert.ok(/^sm_studio_session=[A-Za-z0-9_-]+; HttpOnly; SameSite=Strict; Path=\/$/.test(cookie));
  assert.equal((await http(url)).status, 403, 'bootstrap link is single-use');
  return { origin, cookie: cookie.split(';')[0] };
}

const proposal = (db, principal, id, options) => proposeFact(db, principal, {
  operation: 'put', collection: principal.collections[0], fact_id: id, expected_version: 0,
  content: 'Fictional observation at Site Aurora.', source: 'Fictional test fixture'
}, options);

test('checkout helper uses native Studio, reports count changes and stops on EOF', { timeout: 15000 }, async t => {
  const dir = await sandbox(t);
  const db = await openLocalDb(join(dir, 'memory.db'));
  const writer = assistantPrincipal({ collections: ['fictional'] });
  const app = start(t, dir, launcher);
  try {
    const { origin, cookie } = await boot(app);
    assert.equal(await app.line(), 'PENDING 0');
    const home = await http(origin, { headers: { cookie } });
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.doesNotMatch(await home.text(), /Done \(close server\)/);
    for (const badOrigin of [origin, 'https://fictional.invalid']) {
      const denied = await http(`${origin}/close`, {
        method: 'POST', headers: { cookie, origin: badOrigin }, body: new URLSearchParams({ csrf: 'invalid' })
      });
      assert.equal(denied.status, 403, 'cross-origin and incorrect CSRF requests are denied');
    }

    const expired = await proposal(db, writer, 'fixture.expired', { proposalTtlMs: 1 });
    const active = await proposal(db, writer, 'fixture.pending');
    await proposal(db, { ...writer, owner_id: 'fictional-other-owner' }, 'fixture.not-ours');
    assert.equal(await app.line(), 'PENDING 1', 'counts new collections but not other owners or expired proposals');
    assert.ok(Date.now() >= expired.expires_at_ms);
    await reject(db, { id: active.proposal_id, collection: 'fictional' }, ownerPrincipal({ collections: ['fictional'] }));
    assert.equal(await app.line(), 'PENDING 0');

    app.child.stdin.end();
    assert.deepEqual(await app.closed, [0, null]);
    await assertClosed(origin);
    const { stdout, stderr } = app.output();
    const [url, ...updates] = stdout.split('\n');
    assert.ok(bootstrapPattern.test(url));
    assert.deepEqual(updates, ['PENDING 0', 'PENDING 1', 'PENDING 0', '']);
    assert.equal(stderr, '');
    for (const browser of ['xdg-open', 'open']) {
      await assert.rejects(stat(join(dir, `${browser}.invoked`)), { code: 'ENOENT' });
    }
  } finally { await app.cleanup(); db.close(); }
});

test('installed layout boots with only the runtime allowlist and an encrypted key stays locked', { timeout: 15000 }, async t => {
  const dir = await sandbox(t);
  const installed = await stageBundle(dir);
  const db = await openLocalDb(join(dir, 'memory.db'));
  const passphrase = 'fictional-test-passphrase';
  try { await createLocalKey(db, { keysDir: join(dir, 'keys'), passphrase, setActive: true }); }
  finally { db.close(); }

  const app = start(t, dir, installed, { SHARED_MEMORY_KEY_PASSPHRASE: passphrase });
  try {
    const { origin, cookie } = await boot(app);
    assert.equal(await app.line(), 'PENDING 0');
    const css = await http(`${origin}/assets/studio.css`, { headers: { cookie } });
    assert.equal(css.status, 200);
    await css.text();
    const home = await http(origin, { headers: { cookie } });
    const html = await home.text();
    assert.match(html, /Signing is locked/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrf);
    const denied = await http(`${origin}/inbox/reject`, {
      method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({ csrf })
    });
    assert.equal(denied.status, 409);
    assert.match(await denied.text(), /Signing is locked for this session/);
    app.child.kill('SIGTERM');
    assert.deepEqual(await app.closed, [0, null]);
    await assertClosed(origin);
    assert.equal(app.output().stderr, '');
  } finally { await app.cleanup(); }
});

test('EOF while the server is starting closes the late listener without publishing its token', { timeout: 15000 }, async t => {
  const dir = await sandbox(t);
  const installed = await stageBundle(dir);
  const module = join(dirname(installed), 'runtime/local/studio-server.mjs');
  const started = join(dir, 'started');
  const closed = join(dir, 'closed');
  await rename(module, join(dirname(module), 'real-studio-server.mjs'));
  await writeFile(module, `
    import { writeFileSync } from 'node:fs';
    import { once } from 'node:events';
    import { startStudioServer as start } from './real-studio-server.mjs';
    export async function startStudioServer(...args) {
      const server = await start(...args);
      const eof = once(process.stdin, 'end');
      writeFileSync(${JSON.stringify(started)}, server.origin);
      await eof;
      return { ...server, async close() {
        await server.close();
        writeFileSync(${JSON.stringify(closed)}, 'closed');
      } };
    }
  `);
  const app = start(t, dir, installed);
  try {
    let origin;
    for (let i = 0; i < 100 && !origin; i++) {
      try { origin = await readFile(started, 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; await delay(50); }
    }
    assert.ok(origin, 'real HTTP listener started but the bootstrap has not been published');
    app.child.stdin.end();
    assert.deepEqual(await app.closed, [0, null]);
    assert.equal(await readFile(closed, 'utf8'), 'closed');
    assert.deepEqual(app.output(), { stdout: '', stderr: '' });
    await assertClosed(origin);
  } finally { await app.cleanup(); }
});

test('startup errors leave stdout empty and do not disclose the failing path', { timeout: 10000 }, async t => {
  const dir = await sandbox(t);
  const blocked = join(dir, 'regular-file');
  await writeFile(blocked, '');
  const app = start(t, dir, launcher, { SHARED_MEMORY_DB: join(blocked, 'open', 'fictional-secret') });
  assert.deepEqual(await app.closed, [1, null]);
  assert.deepEqual(app.output(), { stdout: '', stderr: 'Memory Studio could not start or continue.\n' });
});

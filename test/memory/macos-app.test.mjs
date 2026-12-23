/** macOS app wrapper contracts: private entrypoint, token pipe, loopback/auth, test-only fictional DB, lifecycle,
 * independent MCP stdio compatibility, static menu/window/notification/security checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, access, writeFile, symlink, readFile, copyFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal, assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from '../../local/runtime.mjs';
import { proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ENTRY = join(root, 'scripts/macos/studio-entrypoint.mjs');
const CLI = join(root, 'bin/shared-memory.mjs');

function createReader(child) {
  let buffer = '';
  const queue = [];
  const waiters = [];
  const all = [];
  const failWaiters = error => {
    while (waiters.length) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      all.push(line);
      if (waiters.length) {
        const waiter = waiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      } else queue.push(line);
    }
  });
  child.stdout.once('error', () => {});
  child.once('exit', (code, signal) => failWaiters(new Error(`process exited before next line: code=${code} signal=${signal}`)));
  return {
    next(timeoutMs = 10000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('timed out waiting for stdout line'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    all: () => all.slice()
  };
}

function waitExit(child, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
    const timer = setTimeout(() => { cleanup(); reject(new Error('timed out waiting for entrypoint exit')); }, timeoutMs);
    const onExit = (code, signal) => { cleanup(); resolve({ code, signal }); };
    const cleanup = () => { clearTimeout(timer); child.off('exit', onExit); };
    child.once('exit', onExit);
  });
}

function startEntrypoint(args, { env = {} } = {}) {
  const child = spawn(process.execPath, [ENTRY, ...args], {
    env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const reader = createReader(child);
  return { child, reader, handshake: reader.next(), stderr: () => stderr };
}

async function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await alive(pid))) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !(await alive(pid));
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function csrfFrom(origin, cookie) {
  const response = await fetch(`${origin}/settings/import`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const html = await response.text();
  const csrf = /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
  assert.ok(csrf, 'csrf token from a Studio form page');
  return csrf;
}

async function seedLedger(dbPath) {
  const db = await openLocalDb(dbPath);
  try {
    const owner = ownerPrincipal({ collections: ['shared'] });
    const assistant = assistantPrincipal({ client: 'fictional-status-test', collections: ['shared'] });
    const fact = await proposeFact(db, assistant, {
      collection: 'shared', fact_id: 'shared.status.fact', operation: 'put', expected_version: 0,
      content: 'Fictional status fact visible to counts.', source: 'fictional test'
    }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    const written = await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: fact.proposal_id, expected_digest: fact.digest }] });
    assert.deepEqual(written.written, [fact.proposal_id]);
    const pending = await proposeFact(db, assistant, {
      collection: 'shared', fact_id: 'shared.status.pending', operation: 'put', expected_version: 0,
      content: 'Fictional pending secret text never sent over status.', source: 'fictional test'
    }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    return { pendingId: pending.proposal_id };
  } finally { db.close(); }
}

function startMcpStdio(dbPath, collection = 'shared') {
  const child = spawn(process.execPath, [CLI, 'serve', '--db', dbPath, '--collection', collection, '--client', 'fictional-independent-test'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = createReader(child);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  let id = 0;
  const rpc = async (method, params) => {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, ...(params ? { params } : {}) }) + '\n');
    const line = await reader.next(8000);
    const message = JSON.parse(line);
    assert.equal(message.id, requestId, `MCP response id for ${method}`);
    if (message.error) throw new Error(`MCP error ${JSON.stringify(message.error)}`);
    return message.result;
  };
  return {
    child,
    rpc,
    stderr: () => stderr,
    call: async (name, args) => {
      const result = await rpc('tools/call', { name, arguments: args });
      return { ...(result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? '{}')), isError: result.isError };
    },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        await waitExit(child, 5000);
      }
    }
  };
}

test('private entrypoint: native wrapper hides Done, auth intact, session stop keeps helper alive, shutdown exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-entry-'));
  let started;
  try {
    const db = join(dir, 'fictional-entry.db');
    started = startEntrypoint(['--test-db', db]);
    const line = await started.handshake;
    const hello = JSON.parse(line);
    assert.match(hello.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(hello.openUrl.startsWith(`${hello.origin}/open/`));
    const token = hello.openUrl.slice(`${hello.origin}/open/`.length);
    assert.match(token, /^[A-Za-z0-9_-]{32,}$/);
    assert.equal(started.stderr(), '');
    assert.equal(started.reader.all().length, 1, 'single private handshake line');

    const boot = await fetch(hello.openUrl, { redirect: 'manual' });
    assert.equal(boot.status, 303);
    assert.equal(boot.headers.get('location'), '/');
    const setCookie = boot.headers.get('set-cookie');
    assert.match(setCookie, /sm_studio_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(';')[0];

    const replay = await fetch(hello.openUrl, { redirect: 'manual', headers: { cookie } });
    assert.equal(replay.status, 403, 'single-use token cannot be replayed');

    const home = await fetch(`${hello.origin}/`, { headers: { cookie } });
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /Memory Studio/);
    assert.match(html, /Overview/);
    assert.doesNotMatch(html, /form method="post" action="\/close"/, 'native wrapper removes the Done form');
    assert.doesNotMatch(html, /Done \(close server\)/, 'native wrapper removes the Done label');
    assert.match(html, /href="\/inbox"/);
    const csrf = await csrfFrom(hello.origin, cookie);

    const wrongOrigin = await fetch(`${hello.origin}/close`, {
      method: 'POST', headers: { cookie, origin: 'http://127.0.0.1:1', 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${csrf}`
    });
    assert.equal(wrongOrigin.status, 403);

    const closed = await fetch(`${hello.origin}/close`, {
      method: 'POST', headers: { cookie, origin: hello.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${csrf}`
    });
    assert.equal(closed.status, 200);
    assert.match(await closed.text(), /Studio closed/);
    const stopped = JSON.parse(await started.reader.next());
    assert.deepEqual(stopped, { type: 'session', state: 'stopped' });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await alive(started.child.pid), true, 'ending the Studio session must not kill the helper');
    assert.equal(started.stderr(), '');
    assert.doesNotMatch(started.stderr(), /\/open\/[A-Za-z0-9_-]{32,}/, 'token is not written to stderr');

    started.child.stdin.end();
    const exit = await waitExit(started.child);
    assert.equal(exit.code, 0);
    assert.equal(started.stderr(), '');
    assert.equal(started.reader.all().length, 2, 'handshake + session-stop only');
    await access(db);
  } finally {
    if (started?.child && started.child.exitCode === null) started.child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('private entrypoint: status counts use opaque hashes, session restart reuses helper and ledger with a fresh token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-status-'));
  let started;
  try {
    const db = join(dir, 'fictional-status.db');
    started = startEntrypoint(['--test-db', db]);
    const hello = JSON.parse(await started.handshake);
    const boot = await fetch(hello.openUrl, { redirect: 'manual' });
    const cookie = boot.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${hello.origin}/`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /form method="post" action="\/close"/);

    started.child.stdin.write(JSON.stringify({ type: 'status' }) + '\n');
    const empty = JSON.parse(await started.reader.next());
    assert.deepEqual(empty, { type: 'status', facts: 0, pending: 0, pendingKeys: [] });

    const seeded = await seedLedger(db);
    started.child.stdin.write(JSON.stringify({ type: 'status' }) + '\n');
    const statusLine = await started.reader.next();
    const status = JSON.parse(statusLine);
    assert.equal(status.type, 'status');
    assert.equal(status.facts, 1);
    assert.equal(status.pending, 1);
    assert.equal(status.pendingKeys.length, 1);
    assert.match(status.pendingKeys[0], /^[0-9a-f]{16}$/);
    assert.ok(!statusLine.includes('Fictional'), 'status never carries fact/proposal text');
    assert.ok(!statusLine.includes('shared.status.pending'));
    assert.ok(!statusLine.includes(seeded.pendingId), 'status never carries raw proposal IDs');
    assert.ok(!statusLine.includes('status.fact'));

    const csrf = await csrfFrom(hello.origin, cookie);
    const closed = await fetch(`${hello.origin}/close`, {
      method: 'POST', headers: { cookie, origin: hello.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${csrf}`
    });
    assert.equal(closed.status, 200);
    assert.deepEqual(JSON.parse(await started.reader.next()), { type: 'session', state: 'stopped' });
    assert.equal(await alive(started.child.pid), true, 'helper survives session stop for menu counts');

    started.child.stdin.write(JSON.stringify({ type: 'status' }) + '\n');
    const afterStop = JSON.parse(await started.reader.next());
    assert.equal(afterStop.facts, 1);
    assert.equal(afterStop.pending, 1);
    assert.deepEqual(afterStop.pendingKeys, status.pendingKeys);

    started.child.stdin.write(JSON.stringify({ type: 'start' }) + '\n');
    const secondLine = await started.reader.next();
    const second = JSON.parse(secondLine);
    assert.match(second.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(second.openUrl.startsWith(`${second.origin}/open/`));
    assert.notEqual(second.openUrl, hello.openUrl, 'restart uses a fresh single-use session link');
    assert.equal(second.openUrl.split('/open/')[1].includes(hello.openUrl.split('/open/')[1]), false);
    assert.equal(started.child.kill(0), true, 'same helper process');
    assert.equal(started.stderr(), '');

    const freshBoot = await fetch(second.openUrl, { redirect: 'manual' });
    assert.equal(freshBoot.status, 303);
    const freshCookie = freshBoot.headers.get('set-cookie').split(';')[0];
    const freshHome = await fetch(`${second.origin}/`, { headers: { cookie: freshCookie } });
    assert.equal(freshHome.status, 200);
    assert.doesNotMatch(await freshHome.text(), /Done \(close server\)/);
    await assert.rejects(fetch(`${hello.origin}/`), 'old loopback server stopped');
    const oldSession = await fetch(`${second.origin}/`, { headers: { cookie } });
    assert.equal(oldSession.status, 403, 'old session cookie is not valid on the fresh server');

    started.child.stdin.end();
    const exit = await waitExit(started.child);
    assert.equal(exit.code, 0);
    assert.equal(started.stderr(), '');
    const lines = started.reader.all();
    assert.match(lines[0], /"openUrl"/);
    assert.ok(lines.slice(1).every(line => !line.includes('/open/') || line === secondLine), 'only handshake lines contain a token');
  } finally {
    if (started?.child && started.child.exitCode === null) started.child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('test database option accepts only fictional-*.db inside the temporary directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-invalid-'));
  try {
    const cases = [
      ['--test-db', join(root, 'fictional-outside.db')],
      ['--test-db', join(dir, 'real.db')],
      ['--test-db', join(dir, 'fictional-missing-dir', 'fictional-x.db')],
      ['--db', join(dir, 'fictional-x.db')],
      ['--test-db']
    ];
    for (const args of cases) {
      const before = spawnSync('ls', ['-A', dir], { encoding: 'utf8' }).stdout;
      const result = spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.equal(result.status, 1, args.join(' '));
      assert.equal(result.stdout, '');
      assert.equal(spawnSync('ls', ['-A', dir], { encoding: 'utf8' }).stdout, before, 'nothing created for invalid args');
    }
    const outside = join(root, '.artifacts', 'fictional-outside.db');
    const link = join(dir, 'fictional-link.db');
    await symlink(outside, link);
    const linked = spawnSync(process.execPath, [ENTRY, '--test-db', link], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /symbolic link|regular file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('without test option the entrypoint uses the CLI default database path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-default-'));
  try {
    const home = join(dir, 'home');
    await mkdir(home, { recursive: true });
    const started = startEntrypoint([], { env: { SHARED_MEMORY_HOME: home, SHARED_MEMORY_DB: '' } });
    const hello = JSON.parse(await started.handshake);
    assert.match(hello.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    await access(join(home, 'memory.db'));
    started.child.stdin.end();
    const exit = await waitExit(started.child);
    assert.equal(exit.code, 0);
    assert.equal(started.stderr(), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('child exits when parent process is killed abruptly (no orphans)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-orphan-'));
  let parent;
  let childPid = 0;
  try {
    const db = join(dir, 'fictional-orphan.db');
    const parentScript = join(dir, 'parent.mjs');
    await writeFile(parentScript, `
      import { spawn } from 'node:child_process';
      const child = spawn(process.execPath, [process.argv[2], '--test-db', process.argv[3]], { stdio: ['pipe','pipe','pipe'] });
      let buffer = '';
      let sent = false;
      child.stderr.on('data', () => {});
      child.stdout.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const i = buffer.indexOf('\\n');
        if (i >= 0 && !sent) {
          sent = true;
          process.stdout.write(JSON.stringify({ childPid: child.pid, handshake: JSON.parse(buffer.slice(0, i)) }) + '\\n');
        }
      });
      setInterval(() => {}, 1000);
    `);
    parent = spawn(process.execPath, [parentScript, ENTRY, db], { stdio: ['ignore', 'pipe', 'pipe'] });
    const info = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('parent did not report child')), 10000);
      parent.stdout.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const i = buffer.indexOf('\n');
        if (i >= 0) { clearTimeout(timer); resolve(JSON.parse(buffer.slice(0, i))); }
      });
      parent.once('exit', code => { clearTimeout(timer); reject(new Error(`parent exited early: ${code}`)); });
    });
    childPid = info.childPid;
    assert.match(info.handshake.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    parent.kill('SIGKILL');
    assert.equal(await waitDead(childPid, 5000), true, 'entrypoint exits after parent death');
  } finally {
    if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} }
    if (parent && parent.exitCode === null) parent.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('quitting the helper leaves an independent MCP stdio server and the same DB usable: tools/list 7, read and propose', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'macos-app-mcp-'));
  let started;
  let mcp;
  try {
    const db = join(dir, 'fictional-mcp.db');
    await seedLedger(db);
    started = startEntrypoint(['--test-db', db]);
    await started.handshake;
    mcp = startMcpStdio(db);
    const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.serverInfo.name, 'shared-memory-mcp');
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(init.serverInfo.version, pkg.version, 'real local MCP initialize matches package version');
    const before = await mcp.rpc('tools/list');
    assert.equal(before.tools.length, 7);

    // Simulate the app quitting/stopping only its own helper.
    started.child.stdin.end();
    const exit = await waitExit(started.child);
    assert.equal(exit.code, 0);
    assert.equal(started.stderr(), '');
    assert.equal(await alive(mcp.child.pid), true, 'independent MCP stdio server survives helper quit');
    assert.equal(mcp.stderr().replace(/attestation mode: off \(default; no keys or attestations yet\)\n/g, ''), '');

    const tools = await mcp.rpc('tools/list');
    assert.equal(tools.tools.length, 7);
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['delete_fact', 'get_fact', 'get_memory_changes', 'list_facts', 'propose_fact', 'put_fact', 'search_facts']);
    const fact = await mcp.call('get_fact', { collection: 'shared', id: 'shared.status.fact' });
    assert.equal(fact.isError, false);
    assert.match(fact.content, /Fictional status fact visible to counts/);
    const list = await mcp.call('list_facts', { collection: 'shared' });
    assert.equal(list.isError, false);
    assert.ok(list.facts.some(item => item.id === 'shared.status.fact'));
    const proposed = await mcp.call('propose_fact', {
      collection: 'shared', fact_id: 'shared.after.quit', operation: 'put', expected_version: 0,
      content: 'Fictional proposal after app helper quit.', source: 'fictional independent test'
    });
    assert.equal(proposed.isError, false);
    assert.equal(proposed.status, 'pending');
    assert.ok(proposed.proposal_id);

    const check = spawnSync(process.execPath, ['--no-warnings', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      const rows = db.prepare("SELECT COUNT(*) AS c FROM memory_proposals WHERE owner_id='local-owner' AND status='pending' AND payload_json LIKE '%shared.after.quit%'").get();
      db.close();
      process.stdout.write(String(rows.c));
    `, db], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(Number(check.stdout), 1);

    await mcp.stop();
    assert.equal(mcp.child.exitCode, 0);
    mcp = null;
  } finally {
    if (mcp?.child && mcp.child.exitCode === null) mcp.child.kill('SIGKILL');
    if (started?.child && started.child.exitCode === null) started.child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('runtime file allowlist covers the complete relative import graph on an isolated copy without signed builds', async () => {
  const build = await import('../../scripts/build-macos-app.mjs');
  const entry = 'scripts/macos/studio-entrypoint.mjs';
  const allowed = new Set([...build.RUNTIME_FILES, entry]);
  const seen = new Set(), missing = new Set();
  const visit = async file => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.endsWith('.mjs') && !file.endsWith('.js')) return;
    const text = await readFile(join(root, file), 'utf8');
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
      let target = resolve(dirname(join(root, file)), match[1]);
      const relativeTarget = relative(root, target);
      if (!allowed.has(relativeTarget)) {
        if (await access(target).then(() => true, () => false)) missing.add(relativeTarget);
        else if (await access(target + '.mjs').then(() => true, () => false)) missing.add(relativeTarget + '.mjs');
        continue;
      }
      await visit(relativeTarget);
    }
  };
  for (const file of allowed) await visit(file);
  assert.deepEqual([...missing].sort(), [], 'RUNTIME_FILES must include every reachable relative module');

  const dir = await mkdtemp(join(tmpdir(), 'runtime-copy-'));
  try {
    for (const file of allowed) {
      const destination = join(dir, file);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(root, file), destination);
    }
    for (const file of seen) {
      if (!file.endsWith('.mjs') && !file.endsWith('.js')) continue;
      const text = await readFile(join(dir, file), 'utf8');
      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
        let target = resolve(dirname(join(dir, file)), match[1]);
        const exists = await access(target).then(() => true, () => false) || await access(target + '.mjs').then(() => true, () => false);
        assert.ok(exists, `isolated copy missing ${match[1]} imported by ${file}`);
      }
    }
    const cli = join(dir, 'bin/shared-memory.mjs');
    const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') };
    const help = spawnSync(process.execPath, ['--experimental-sqlite', cli, '--help'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /shared-memory:/);
    const status = spawnSync(process.execPath, ['--experimental-sqlite', cli, '--db', join(dir, 'fictional-copy.db'), 'status'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /database/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runtime allowlist covers every Studio page, asset and font with no duplicates or stale Studio entries', async () => {
  const build = await import('../../scripts/build-macos-app.mjs');
  assert.equal(new Set(build.RUNTIME_FILES).size, build.RUNTIME_FILES.length, 'RUNTIME_FILES has no duplicates');
  const pages = (await readdir(join(root, 'local/studio/pages'))).filter(name => name.endsWith('.mjs')).sort()
    .map(name => `local/studio/pages/${name}`);
  const fonts = (await readdir(join(root, 'local/studio/assets/fonts'))).map(name => `local/studio/assets/fonts/${name}`);
  const assets = ['local/studio/assets/studio.css', 'local/studio/assets/studio.js', ...fonts];
  const core = ['local/studio/actions.mjs', 'local/studio/components.mjs', 'local/studio/errors.mjs', 'local/studio/http.mjs', 'local/studio/layout.mjs', 'local/studio/preview-jobs.mjs', 'local/studio/preview-view.mjs', 'local/studio/read-model.mjs', 'local/studio/router.mjs'];
  const expectedStudio = [...new Set([...pages, ...assets, ...core])].sort();
  const listedStudio = build.RUNTIME_FILES.filter(file => file.startsWith('local/studio/')).sort();
  assert.deepEqual(listedStudio, expectedStudio, 'RUNTIME_FILES must include every Studio page/asset and no stale entries');
  const indexText = await readFile(join(root, 'local/studio/pages/index.mjs'), 'utf8');
  for (const page of pages) {
    if (page.endsWith('/index.mjs')) continue;
    assert.ok(indexText.includes(`./${page.split('/').at(-1)}`), `pages/index.mjs imports ${page}`);
  }
  for (const page of ['start.mjs', 'overview.mjs', 'inspector.mjs', 'trust.mjs']) assert.ok(pages.includes(`local/studio/pages/${page}`), page);
});

test('build and wrapper sources keep the security and allowlist contracts', async () => {
  const build = await import('../../scripts/build-macos-app.mjs');
  assert.equal(build.NODE_VERSION, '22.22.2');
  for (const arch of ['arm64', 'x64']) {
    const dist = build.NODE_DISTRIBUTIONS[arch];
    assert.match(dist.url, new RegExp(`^https://nodejs\\.org/dist/v${build.NODE_VERSION}/node-v${build.NODE_VERSION}-darwin-${arch}\\.tar\\.gz$`));
    assert.match(dist.sha256, /^[0-9a-f]{64}$/);
  }
  for (const file of build.RUNTIME_FILES) {
    await access(join(root, file));
    assert.doesNotMatch(file, /(?:^|\/)(?:test|tests|docs|fixtures|evals|node_modules)(?:\/|$)|\.(?:db|sqlite|env|pem|key|token)$/);
  }
  assert.ok(!build.RUNTIME_FILES.some(file => file.includes('scripts/') || file.includes('package.json')));
  for (const source of ['MemoryStudioApp.swift', 'StudioRootView.swift', 'StudioWindowManager.swift', 'StudioMainMenu.swift', 'StudioMenuBar.swift', 'StudioNotifications.swift']) {
    assert.ok(build.SWIFT_SOURCES.includes(`scripts/macos/app/${source}`), source);
  }

  const buildText = await readFile(join(root, 'scripts/build-macos-app.mjs'), 'utf8');
  assert.match(buildText, /sha256/);
  assert.match(buildText, /lipo.*-archs/s);
  assert.match(buildText, /otool/);
  assert.match(buildText, /--sign/, 'ad-hoc signing');
  assert.match(buildText, /codesign.*--verify.*--deep.*--strict/s);
  assert.match(buildText, /hdiutil.*verify/);
  assert.match(buildText, /symlinkSync\('\/Applications'/);
  assert.match(buildText, /attach.*-nobrowse.*-readonly/s);
  assert.match(buildText, /detach/);
  assert.doesNotMatch(buildText, /Developer ID Application|notarytool|notarize|xcrun.*notary|security find-identity/);
  assert.doesNotMatch(buildText, /sudo |brew install|npm install -g/);

  const controller = await readFile(join(root, 'scripts/macos/app/StudioController.swift'), 'utf8');
  assert.match(controller, /executableURL = nodeURL/);
  assert.match(controller, /child\.arguments = arguments/);
  assert.doesNotMatch(controller, /\/bin\/(?:sh|bash)|NSTask|launchedProcess|Process\.shell/);
  assert.match(controller, /host == "127\.0\.0\.1"/);
  assert.match(controller, /http:\/\/127\.0\.0\.1:/);
  assert.match(controller, /\[A-Za-z0-9_-\]\{32,128\}/);
  assert.match(controller, /child\.standardInput = input/);
  assert.match(controller, /kill\(child\.processIdentifier, SIGKILL\)/);
  assert.match(controller, /"type": "status"/);
  assert.match(controller, /"type": "start"/);
  assert.match(controller, /handleSessionStopped\(\)/);
  assert.match(controller, /case \.idle/);
  assert.doesNotMatch(controller, /pkill|killall|NSRunningApplication|shared-memory\.mjs.*serve/);
  assert.doesNotMatch(controller, /print\(|NSLog|logger\./);

  const web = await readFile(join(root, 'scripts/macos/app/StudioWebView.swift'), 'utf8');
  assert.match(web, /websiteDataStore = \.nonPersistent\(\)/);
  assert.match(web, /underPageBackgroundColor/);
  assert.match(web, /name: "studioTheme"/);
  assert.match(web, /WKScriptMessageHandler/);
  assert.match(web, /createWebViewWith[\s\S]*?nil/);
  assert.match(web, /decidePolicyFor navigationAction[\s\S]*?targetFrame != nil, isAllowed\(navigationAction\.request\.url\)[\s\S]*?\.cancel/);
  assert.match(web, /Content-Disposition/);
  assert.match(web, /WKDownloadDelegate/);
  assert.match(web, /runOpenPanelWith/);
  assert.match(web, /NSSavePanel/);
  assert.match(web, /NSOpenPanel/);
  assert.match(web, /takeRouteRequest/);

  const app = await readFile(join(root, 'scripts/macos/app/MemoryStudioApp.swift'), 'utf8');
  assert.match(app, /applicationShouldTerminateAfterLastWindowClosed[\s\S]*?false/);
  assert.match(app, /applicationShouldHandleReopen/);
  assert.match(app, /applicationWillTerminate[\s\S]*?controller\.shutdown\(\)/);
  assert.match(app, /StudioMenuBarController/);
  assert.match(app, /statusInterval/);
  assert.doesNotMatch(app, /Window\("Memory Studio", id: "main"\)/);
  assert.doesNotMatch(app, /requestAuthorization/);

  const rootView = await readFile(join(root, 'scripts/macos/app/StudioRootView.swift'), 'utf8');
  assert.match(rootView, /@Environment\(\\\.colorScheme\)/);
  assert.match(rootView, /case \.idle/);
  assert.match(rootView, /Session ended after inactivity/);

  const windowManager = await readFile(join(root, 'scripts/macos/app/StudioWindowManager.swift'), 'utf8');
  assert.match(windowManager, /private\(set\) var window: NSWindow\?/);
  assert.match(windowManager, /if let window \{ return window \}/);
  assert.match(windowManager, /func windowShouldClose[\s\S]*?hideWindow\(\)[\s\S]*?return false/);
  assert.match(windowManager, /orderOut\(nil\)/);
  assert.match(windowManager, /func handleReopen[\s\S]*?show\(route: nil\)/);
  assert.match(windowManager, /final class StudioWindow: NSWindow/);
  assert.match(windowManager, /performKeyEquivalent\(with event: NSEvent\)[\s\S]*?charactersIgnoringModifiers\?\.lowercased\(\) == "w"[\s\S]*?onCommandW\?\(\)/);
  assert.match(windowManager, /onCommandW = \{/);

  const mainMenu = await readFile(join(root, 'scripts/macos/app/StudioMainMenu.swift'), 'utf8');
  assert.match(mainMenu, /keyEquivalent: "w"/);
  assert.match(mainMenu, /keyEquivalent: "q"/);
  assert.match(mainMenu, /hideTarget/);

  const menuBar = await readFile(join(root, 'scripts/macos/app/StudioMenuBar.swift'), 'utf8');
  assert.match(menuBar, /NSStatusBar/);
  assert.match(menuBar, /isTemplate = true/);
  for (const label of ['Open Memory Studio', 'Review proposals \\(Inbox\\)', 'Memory health', 'Settings', 'Quit', 'Notify Me About New Proposals', 'Facts:']) {
    assert.match(menuBar, new RegExp(label));
  }
  assert.match(menuBar, /menuWillOpen/);
  assert.doesNotMatch(menuBar, /requestAuthorization|fetch\(|URLSession|shared-memory/);

  const notifications = await readFile(join(root, 'scripts/macos/app/StudioNotifications.swift'), 'utf8');
  assert.match(notifications, /protocol StudioNotificationScheduling/);
  assert.match(notifications, /requestAuthorization/);
  assert.match(notifications, /notificationBody = "New proposals are waiting for review\."/);
  assert.match(notifications, /interruptionLevel = \.passive/);
  assert.match(notifications, /func setOptIn/);
  assert.match(notifications, /func observe/);
  assert.match(notifications, /policy\.observe/);
  assert.doesNotMatch(notifications, /init\(\)\s*\{[^}]*requestAuthorization/s);
  assert.doesNotMatch(notifications, /content\.body\s*=\s*.*(?:counts|fact|source|key)|content\.title\s*=\s*.*(?:fact|source|key)/);

  const testDb = await readFile(join(root, 'scripts/macos/app/TestDatabase.swift'), 'utf8');
  assert.match(testDb, /fictional-\[A-Za-z0-9\._-\]\+/);
  assert.match(testDb, /temporaryDirectory/);
  assert.match(testDb, /--test-db/);

  const entry = await readFile(ENTRY, 'utf8');
  assert.match(entry, /openBrowser: false/);
  assert.match(entry, /log: \(\) => \{\}/);
  assert.match(entry, /process\.ppid !== startedPpid/);
  assert.match(entry, /process\.stdin\.on\('end'/);
  assert.match(entry, /defaultDatabasePath\(\)/);
  assert.match(entry, /nativeWrapper: true/);
  assert.match(entry, /writeLine\(\{ origin: started\.origin, openUrl: started\.openUrl \}\)/);
  assert.match(entry, /message\.type === 'status'/);
  assert.match(entry, /message\.type === 'start'/);
  assert.match(entry, /createHash\('sha256'\)/);
  assert.doesNotMatch(entry, /--db/);
  assert.doesNotMatch(entry, /console\.log|writeFile/);

  const layout = await readFile(join(root, 'local/studio/layout.mjs'), 'utf8');
  assert.match(layout, /nativeWrapper = false/);
  assert.match(layout, /nativeWrapper \? '' : `<form method="post" action="\/close">/);
  const server = await readFile(join(root, 'local/studio-server.mjs'), 'utf8');
  assert.match(server, /nativeWrapper = false/);
});

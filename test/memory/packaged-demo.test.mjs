/** Smoke the extracted npm archive's demo journey, offline and on loopback only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, readdir, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pathEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const hasPython = process.platform !== 'win32' &&
  spawnSync('python3', ['-I', '-S', '-c', 'import pty'], {
    env: pathEnv, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL'
  }).status === 0;

const fact = { id: 'onboarding.preference', version: 1, source: 'fictional getting-started example',
  content: 'In the fictional demo, I prefer morning training.' };
const expectedRequest = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_fact',
  arguments: { collection: 'shared', operation: 'put', fact_id: fact.id, expected_version: 0,
    content: fact.content, source: fact.source } } };
const hidden = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)?.[1];
const htmlDecode = value => value.replace(/&(#x[0-9a-f]+|#\d+|quot|amp|lt|gt|apos);/gi, (_, entity) => {
  const named = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
  if (entity in named) return named[entity];
  const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  assert.ok(Number.isInteger(code) && code >= 0 && code <= 0x10ffff, 'invalid HTML entity');
  return String.fromCodePoint(code);
});

function parseJson(value, label) {
  try { return JSON.parse(value); } catch { assert.fail(`${label} did not contain valid JSON`); }
}

// Recognize only the literal words and quoting emitted by fictionalDemoProposal.
// The pipe and && are delimiters to validate, not instructions to execute.
const and = Symbol('&&'), pipe = Symbol('|');
function demoWords(source) {
  const token = /(?:'[^']*'(?:\\''[^']*')*|[A-Za-z0-9_./:=@%+-]+|&&|\|)(?= |$)/y;
  const words = [];
  for (let offset = 0; offset < source.length; offset = token.lastIndex + 1) {
    token.lastIndex = offset;
    const word = token.exec(source)?.[0];
    assert.ok(word !== undefined, 'unsupported syntax in Start proposal');
    words.push(word === '&&' ? and : word === '|' ? pipe
      : word[0] === "'" ? word.slice(1, -1).replaceAll("'\\''", "'") : word);
  }
  return words;
}

async function validateProposal(html, tmp, node, cli) {
  const block = /<pre id="start-demo-proposal"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
  assert.ok(block, 'Start did not render the proposal snippet');
  const words = demoWords(htmlDecode(block));
  const [, , database, , , , request, , executable, bin, ...args] = words;
  assert.ok(isDeepStrictEqual(words.slice(0, 8),
    ['test', '-f', database, and, 'printf', '%s\\n', request, pipe]), 'unexpected Start pipeline');
  assert.ok(words.slice(8).every(word => typeof word === 'string'), 'unexpected operator in Start arguments');
  assert.ok(isDeepStrictEqual(parseJson(request, 'Start proposal'), expectedRequest), 'unexpected Start RPC payload');
  assert.ok(executable && isAbsolute(executable), 'expected an absolute Node path');
  assert.ok(await realpath(executable).catch(() => null) === node, 'expected the test Node executable');
  assert.ok(bin === cli && await realpath(bin).catch(() => null) === cli, 'expected the extracted CLI bin');
  const keysDir = args[6];
  assert.ok(database && isAbsolute(database) && basename(database) === 'memory.db', 'unexpected demo DB path');
  const demoDir = dirname(database);
  assert.ok(dirname(demoDir) === tmp && basename(demoDir).startsWith('shared-memory-demo-'),
    'demo directory is not directly under the isolated temp root');
  assert.ok(isDeepStrictEqual(args, ['serve', '--client', 'fictional-demo', '--db', database, '--keys-dir',
    join(demoDir, 'keys'), '--collection', 'shared', '--attestation', 'off', '--no-anchors', '--ollama', '']),
  'unexpected Start serve arguments');
  assert.ok(await realpath(database).catch(() => null) === database && (await lstat(database)).isFile(),
    'expected a real demo DB inside the temp root');
  assert.ok(await realpath(keysDir).catch(() => null) === keysDir && (await lstat(keysDir)).isDirectory(),
    'expected a real demo keystore inside the temp root');
  assert.equal((await readdir(keysDir)).length, 0, 'expected an empty demo keystore');
  return { argv: [bin, ...args], request, database, keysDir, demoDir };
}

function http(port, path, cookie, fields, signal) {
  const body = fields === undefined ? undefined : new URLSearchParams(fields).toString();
  const headers = { connection: 'close', ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : {
    origin: `http://127.0.0.1:${port}`, 'content-type': 'application/x-www-form-urlencoded',
    'content-length': Buffer.byteLength(body)
  }) };
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Studio loopback request failed'));
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
      headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

const PTY = String.raw`
import os, pty, re, select, signal, subprocess, sys, time

stopping = False
def stop(*_):
    global stopping
    stopping = True
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)

def run():
    master, slave = pty.openpty()
    child = None
    try:
        child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
        os.close(slave)
        slave = None
        pattern = re.compile(rb'(http://127\.0\.0\.1:\d+/open/[A-Za-z0-9_-]+)\r?\n')
        output = b''
        deadline = time.monotonic() + 20
        announced = False
        while not stopping and time.monotonic() < deadline:
            status = child.poll()
            if status is not None:
                return status if announced else 1
            ready, _, _ = select.select([master], [], [], 0.1)
            if not ready:
                continue
            try:
                chunk = os.read(master, 4096)
            except OSError:
                # The slave can close just before waitpid sees the normal exit.
                return child.wait(timeout=2) if announced else 1
            if not announced:
                output = (output + chunk)[-16384:]
                match = pattern.search(output)
                if match:
                    print(match.group(1).decode('ascii'), flush=True)
                    announced = True
                    output = b''
                    deadline = time.monotonic() + 60
        return 1
    finally:
        if slave is not None:
            os.close(slave)
        try:
            if child is not None and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        finally:
            os.close(master)

sys.exit(run())
`;

async function bounded(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function startStudio(node, cli, cwd, env, signal) {
  // A separate group lets cleanup target only this helper and its Studio child.
  const child = spawn('python3', ['-I', '-S', '-u', '-c', PTY, node, cli, 'ui', '--demo', '--no-open'],
    { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  child.on('error', () => {}); // Failure is reported without argv via ready()/done.
  const done = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const opening = new Promise(resolve => {
    lines.once('line', resolve);
    lines.once('close', () => resolve(''));
  });
  const terminate = () => child.kill('SIGTERM');
  if (signal.aborted) terminate();
  else signal.addEventListener('abort', terminate, { once: true });
  return {
    done,
    ready: () => bounded(opening, 22000, 'Studio PTY startup timed out'),
    async cleanup() {
      signal.removeEventListener('abort', terminate);
      if (child.exitCode === null && child.signalCode === null) terminate();
      try {
        await bounded(done, 5000, 'Studio PTY cleanup timed out');
      } catch {
        if (child.pid !== undefined) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await bounded(done, 5000, 'Studio PTY did not close after forced cleanup');
      } finally { lines.close(); }
    }
  };
}

function run(command, args, { cwd, env, timeout, input } = {}) {
  return spawnSync(command, args, { cwd, env, timeout, input, encoding: 'utf8', killSignal: 'SIGKILL' });
}

function contextFacts(html) {
  const block = /<pre id="inspector-context"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
  assert.ok(block, 'Inspector did not render the compiler output');
  const payload = /<shared_memory_data collection="shared">\n([^\n]*)\n<\/shared_memory_data>/.exec(htmlDecode(block))?.[1];
  return parseJson(payload, 'Inspector context data block');
}

async function assertRemoved(path) {
  try { await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return;
    assert.fail('could not verify removal of demo data');
  }
  assert.fail('Studio left demo data behind');
}

test('extracted package demo supports one-time session, approval, Inspector and cleanup',
  { skip: !hasPython && 'requires python3 with PTY support', timeout: 120000 }, async t => {
    const tmp = await mkdtemp(join(await realpath(tmpdir()), 'packaged-demo-'));
    const unpack = join(tmp, "extracted Studio's archive"), outside = join(tmp, 'outside'), home = join(tmp, 'fake-home');
    const env = { ...pathEnv, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, LANG: 'C.UTF-8',
      SHARED_MEMORY_HOME: join(home, '.shared-memory-mcp'), npm_config_cache: join(tmp, 'npm-cache'),
      npm_config_userconfig: join(tmp, 'user-npmrc'), npm_config_globalconfig: join(tmp, 'global-npmrc') };
    let studio;
    try {
      await Promise.all([mkdir(unpack), mkdir(outside), mkdir(home)]);
      const packed = run('npm', ['pack', '--offline', '--ignore-scripts', '--pack-destination', tmp],
        { cwd: root, env, timeout: 30000 });
      assert.equal(packed.status, 0, 'offline npm pack failed');
      const archives = (await readdir(tmp)).filter(name => name.endsWith('.tgz'));
      assert.equal(archives.length, 1, 'expected one npm tarball');
      const extracted = run('tar', ['-xzf', join(tmp, archives[0]), '-C', unpack], { cwd: outside, env, timeout: 15000 });
      assert.equal(extracted.status, 0, 'tar extraction failed');
      const cli = join(unpack, 'package/bin/shared-memory.mjs');
      const node = await realpath(process.execPath);
      assert.ok(await realpath(cli).catch(() => null) === cli && (await lstat(cli)).isFile(), 'missing extracted CLI bin');

      studio = startStudio(node, cli, outside, env, t.signal);
      const link = /^http:\/\/127\.0\.0\.1:(\d{1,5})(\/open\/[A-Za-z0-9_-]+)$/.exec(await studio.ready());
      assert.ok(link && Number(link[1]) > 0 && Number(link[1]) <= 65535, 'Studio did not publish a loopback session link');
      const [, port, openPath] = link;
      const get = (path, cookie) => http(port, path, cookie, undefined, t.signal);
      const open = await get(openPath);
      assert.equal(open.status, 303, 'first use of the session link must redirect');
      const cookie = (open.headers['set-cookie'] ?? []).find(value => value.startsWith('sm_studio_session='))?.split(';')[0];
      assert.ok(cookie?.length > 'sm_studio_session='.length, 'missing session cookie');
      assert.equal((await get(openPath)).status, 403, 'session link must be single-use');
      const post = (path, fields) => http(port, path, cookie, fields, t.signal);
      const start = await get('/start', cookie);
      assert.equal(start.status, 200);
      assert.ok(start.text.includes('Isolated fictional demo.'), 'Start did not identify demo mode');
      const { argv, request, database, keysDir, demoDir } = await validateProposal(start.text, tmp, node, cli);
      const proposal = run(node, argv, { cwd: outside, env, input: `${request}\n`, timeout: 15000 });
      assert.equal(proposal.status, 0, 'extracted stdio proposal command failed');
      const rpc = parseJson(proposal.stdout, 'stdio response');
      const pending = rpc?.result?.structuredContent;
      assert.ok(rpc?.jsonrpc === '2.0' && rpc.id === 1 && pending?.status === 'pending', 'proposal did not stay pending');

      const inbox = await get('/inbox', cookie);
      assert.equal(inbox.status, 200);
      assert.ok(inbox.text.includes(fact.id) && inbox.text.includes(fact.content), 'Inbox did not show the proposed fact');
      const approve = /<form method="post" action="\/inbox\/approve">([\s\S]*?)<\/form>/.exec(inbox.text)?.[1];
      assert.ok(approve, 'missing Inbox approve form');
      const csrf = hidden(approve, 'csrf'), proposalId = hidden(approve, 'proposal_id'), digest = hidden(approve, 'expected_digest');
      assert.ok(csrf && proposalId && digest && proposalId === pending.proposal_id && digest === pending.digest &&
        hidden(approve, 'collection') === 'shared', 'Inbox approval form did not identify the pending proposal');

      const query = { csrf, collection: 'shared', mode: 'lexical', q: 'morning training', budget: '2000' };
      const before = await post('/inspector', query);
      assert.equal(before.status, 200);
      assert.ok(before.text.includes('No candidates returned') && !before.text.includes(fact.id) &&
        !before.text.includes(fact.content), 'an unapproved fact appeared in Inspector');
      assert.ok(isDeepStrictEqual(contextFacts(before.text), []), 'context included unapproved data');

      const approved = await post('/inbox/approve', { csrf, collection: 'shared', proposal_id: proposalId, expected_digest: digest });
      assert.equal(approved.status, 303);
      assert.ok(approved.headers.location === `/inbox?notice=approved&fact_collection=shared&fact_id=${encodeURIComponent(fact.id)}`, 'Inbox did not report approval');
      const inspected = await post('/inspector', query);
      assert.equal(inspected.status, 200);
      const candidate = /<article class="panel" aria-labelledby="candidate-1">([\s\S]*?)<\/article>/.exec(inspected.text)?.[1];
      assert.ok(inspected.text.includes('Returned candidates (1)') &&
        candidate?.includes(`<a href="/library/fact/shared/${fact.id}">${fact.id}</a>`) &&
        candidate.includes('Lexical BM25 score') && candidate.includes(fact.source) &&
        candidate.includes(`<pre tabindex="0" aria-label="Returned text">${fact.content}</pre>`),
      'Inspector did not return the expected BM25 candidate');
      assert.ok(isDeepStrictEqual(contextFacts(inspected.text), [fact]), 'Inspector context did not contain the exact approved fact');

      const closed = await post('/close', { csrf });
      assert.equal(closed.status, 200);
      assert.equal(await bounded(studio.done, 8000, 'Studio did not stop after Done'), 0, 'Studio did not exit normally');
      for (const path of [database, keysDir, demoDir]) await assertRemoved(path);
      assert.equal((await readdir(home)).length, 0, 'fake HOME was changed');
      assert.equal((await readdir(outside)).length, 0, 'external working directory was changed');
    } finally {
      try { await studio?.cleanup(); } finally { await rm(tmp, { recursive: true, force: true }); }
    }
  });

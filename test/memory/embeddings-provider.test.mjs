/** The built-in provider against a fictional child process; the real child only to see it refuse bad files. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinEmbeddingProvider } from '../../local/embeddings/provider.mjs';
import { hollowModel } from './embeddings-testkit.mjs';

const PROVIDER = new URL('../../local/embeddings/provider.mjs', import.meta.url).href;
let dir, child, dying;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'embeddings-provider-'));
  child = join(dir, 'child.mjs');
  await writeFile(child, `process.on('disconnect', () => process.exit(0));
process.send({ ready: true });
const vector = n => Array.from({ length: 384 }, (_, i) => i === n % 384 ? 1 : 0);
process.on('message', ({ id, texts }) => {
  if (texts[0] === 'hang') return;
  if (texts[0] === 'crash') process.exit(1);
  if (texts[0] === 'error') return process.send({ id, error: 'EMBEDDING_FAILED' });
  if (texts[0] === 'short') return process.send({ id, vectors: [[1, 2]] });
  if (texts[0] === 'env') return process.send({ id, vectors: [vector(Object.keys(process.env).filter(k => k !== 'NODE_CHANNEL_FD' && k !== 'NODE_CHANNEL_SERIALIZATION_MODE' && k !== '__CF_USER_TEXT_ENCODING' && k !== 'SystemRoot').length + process.execArgv.length)] });
  process.send({ id, vectors: texts.map(t => vector(t.length)) });
});
`);
  dying = join(dir, 'dying.mjs');
  await writeFile(dying, 'process.exit(1);\n');
});
after(() => rm(dir, { recursive: true, force: true }));

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition, ms = 5000) => {
  const end = Date.now() + ms;
  while (!condition()) { assert.ok(Date.now() < end, 'timed out'); await new Promise(r => setTimeout(r, 10)); }
};
const provider = (t, options = {}) => {
  const made = builtinEmbeddingProvider({ modelsDir: dir, childPath: child, ...options });
  t.after(() => made.close());
  return made;
};

test('starts at the first text, keeps the order, and gets a bare environment', async t => {
  const p = provider(t);
  assert.equal(p.pid, null);
  assert.equal(p.dimensions, 384);
  assert.match(p.fingerprint, /^builtin:paraphrase-multilingual-MiniLM-L12-v2@e8f8c211\//);
  const [a, b] = await Promise.all([p.embed('ab'), p.embedMany(['abc', 'abcd'])]);
  assert.equal(a[2], 1);
  assert.deepEqual(b.map(v => v.indexOf(1)), [3, 4]);
  assert.equal((await p.embed('env'))[0], 1, 'no inherited variables or Node flags');
  for (const bad of [[], [''], Array(33).fill('x'), 'x']) await assert.rejects(p.embedMany(bad), /Invalid embedding input/);
});

test('stops after the idle time and starts again when asked', async t => {
  const p = provider(t, { idleMs: 30 });
  await p.embed('one');
  const first = p.pid;
  await until(() => p.pid === null && !alive(first));
  await p.embed('two');
  assert.notEqual(p.pid, first);
});

test('a timeout, a crash, an error or a bad answer rejects and never reuses a dead process', async t => {
  const p = provider(t, { timeoutMs: 400 });
  await p.embed('warm');
  const first = p.pid;
  await assert.rejects(p.embed('hang'), { code: 'BUILTIN_TIMEOUT' });
  await until(() => !alive(first));
  await assert.rejects(p.embed('crash'), { code: 'BUILTIN_UNAVAILABLE' });
  await assert.rejects(p.embed('error'), { code: 'BUILTIN_EMBEDDING_FAILED' });
  await assert.rejects(p.embed('short'), { code: 'BUILTIN_EMBEDDING_FAILED' });
  assert.equal((await p.embed('fine'))[4], 1);
});

test('after a failed start there is a pause before the next one', async t => {
  let offset = 0;
  const p = provider(t, { childPath: dying, cooldownMs: 60_000, clock: () => Date.now() + offset });
  await assert.rejects(p.embed('x'), { code: 'BUILTIN_UNAVAILABLE' });
  const started = Date.now();
  await assert.rejects(p.embed('x'), { code: 'BUILTIN_UNAVAILABLE' });
  assert.ok(Date.now() - started < 50 && p.pid === null, 'no new process during the pause');
  offset = 61_000;
  const retry = p.embed('x');
  await until(() => true);
  await assert.rejects(retry, { code: 'BUILTIN_UNAVAILABLE' });
});

test('close stops the process, rejects what is waiting and refuses more', async t => {
  const p = provider(t);
  await p.embed('x');
  const pid = p.pid;
  const waiting = assert.rejects(p.embed('hang'), { code: 'BUILTIN_CLOSED' });
  await new Promise(r => setTimeout(r, 20));
  await p.close();
  await waiting;
  assert.equal(alive(pid), false);
  await assert.rejects(p.embed('x'), { code: 'BUILTIN_CLOSED' });
});

test('the real model process refuses files that do not match their pins', async t => {
  const modelsDir = await mkdtemp(join(dir, 'hollow-'));
  hollowModel(modelsDir);
  const p = builtinEmbeddingProvider({ modelsDir });
  t.after(() => p.close());
  await assert.rejects(p.embed('x'), { code: 'BUILTIN_UNAVAILABLE' });
  const none = builtinEmbeddingProvider({ modelsDir: join(dir, 'absent') });
  t.after(() => none.close());
  await assert.rejects(none.embed('x'), { code: 'BUILTIN_UNAVAILABLE' });
});

test('a program that ends, or is killed, leaves no model process behind', async () => {
  const script = `const { builtinEmbeddingProvider } = await import(${JSON.stringify(PROVIDER)});
const p = builtinEmbeddingProvider({ childPath: ${JSON.stringify(child)} });
await p.embed('x'); console.log(p.pid);
if (process.argv[1] === 'stay') { p.embed('hang').catch(() => {}); setInterval(() => {}, 1000); }`;
  for (const mode of ['end', 'stay']) {
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise(r => parent.on('exit', r));
    const pid = Number(await new Promise(r => parent.stdout.once('data', d => r(String(d)))));
    if (mode === 'stay') parent.kill('SIGKILL');
    await exited;
    await until(() => !alive(pid));
  }
});

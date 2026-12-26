/**
 * The built-in embedding provider, with the same shape as ollamaEmbeddingProvider. The model runs in child.mjs:
 * started at the first text, stopped after a pause, never keeping the parent alive while idle.
 */
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MANIFEST, defaultModelsDir, modelDirectory } from './manifest.mjs';

const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url));

const unavailable = code => Object.assign(new Error(code), { code });

/**
 * `timeoutMs` covers queueing, starting and computing, and stays well inside the indexer's 30 s lease.
 * `childPath` exists for tests only and is never taken from configuration.
 */
export function builtinEmbeddingProvider({ modelsDir = defaultModelsDir(), idleMs = 60_000, timeoutMs = 20_000, cooldownMs = 30_000, childPath = CHILD, clock = Date.now } = {}) {
  const directory = modelDirectory(modelsDir);
  let worker = null, idle = null, queue = Promise.resolve(), waiting = 0, failedAt = -Infinity, closed = false, nextId = 0;

  /** Every way a child ends passes here; a late event from an older child changes nothing. */
  function stop(target, code = 'BUILTIN_UNAVAILABLE') {
    if (!target || target.stopped) return;
    target.stopped = true;
    // Running out of a caller's budget says nothing about whether the model can start.
    if (!target.ready && code !== 'BUILTIN_BUDGET') failedAt = clock();
    if (worker === target) worker = null;
    // Without a pid the spawn failed, and kill() on such a handle signals this program's whole process group.
    if (target.process.pid !== undefined) target.process.kill('SIGKILL');
    target.settle?.(unavailable(code));
  }

  function start() {
    if (clock() - failedAt < cooldownMs) throw unavailable('BUILTIN_UNAVAILABLE');
    // A minimal environment and no inherited Node flags.
    const env = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    let child;
    try { child = fork(childPath, [directory], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); }
    catch { failedAt = clock(); throw unavailable('BUILTIN_UNAVAILABLE'); }
    const target = { process: child, ready: false, settle: null, id: null, stopped: false };
    child.on('message', message => {
      if (message?.ready) { target.ready = true; return; }
      if (message?.id !== target.id) return;
      target.settle?.(message.error ? unavailable('BUILTIN_EMBEDDING_FAILED') : null, message.vectors);
    });
    child.on('error', () => stop(target));
    child.on('exit', () => stop(target));
    return target;
  }

  /** The child keeps the parent alive only while a request is out; the timer below does that. */
  const release = target => { target.process.unref(); target.process.channel?.unref(); };

  function exchange(texts, deadline, expiry) {
    if (closed) return Promise.reject(unavailable('BUILTIN_CLOSED'));
    const left = deadline - clock();
    if (left <= 0) return Promise.reject(unavailable(expiry));
    clearTimeout(idle);
    let target;
    try { target = worker ??= start(); }
    catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop(target, expiry), left);
      target.id = ++nextId;
      target.settle = (error, vectors) => {
        target.settle = null;
        clearTimeout(timer);
        if (error) return reject(error);
        if (!valid(vectors, texts.length)) { stop(target); return reject(unavailable('BUILTIN_EMBEDDING_FAILED')); }
        resolve(vectors);
      };
      release(target);
      try { target.process.send({ id: target.id, texts }, error => { if (error) stop(target); }); }
      catch { stop(target); }
    });
  }

  const valid = (vectors, count) => Array.isArray(vectors) && vectors.length === count && vectors.every(vector =>
    Array.isArray(vector) && vector.length === MANIFEST.dimensions && vector.every(Number.isFinite) && vector.some(value => value !== 0));

  /** `timeoutMs` in the call can only shorten the limit: it is what is left of a caller's budget. */
  function embedMany(texts, { timeoutMs: budget = Infinity } = {}) {
    if (!Array.isArray(texts) || !texts.length || texts.length > 32 || texts.some(t => typeof t !== 'string' || !t)) {
      return Promise.reject(new Error('Invalid embedding input'));
    }
    const deadline = clock() + Math.min(timeoutMs, budget);
    const expiry = budget < timeoutMs ? 'BUILTIN_BUDGET' : 'BUILTIN_TIMEOUT';
    waiting++;
    // A timer armed by an earlier request must not stop the model while this one is out.
    clearTimeout(idle);
    const result = queue.then(() => exchange(texts, deadline, expiry)).finally(() => {
      if (--waiting || !worker) return;
      const target = worker;
      clearTimeout(idle);
      idle = setTimeout(() => stop(target), idleMs);
      idle.unref();
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    fingerprint: MANIFEST.fingerprint,
    dimensions: MANIFEST.dimensions,
    embedMany,
    async embed(text, options) { return (await embedMany([text], options))[0]; },
    /** The process id of the running model, or null. */
    get pid() { return worker?.process.pid ?? null; },
    /** Stops the model and refuses further texts. */
    async close() {
      closed = true;
      clearTimeout(idle);
      const target = worker;
      if (!target) return;
      const gone = new Promise(resolve => {
        if (target.process.exitCode !== null || target.process.signalCode !== null) return resolve();
        target.process.ref();
        target.process.once('exit', resolve);
        // A child that never started reports 'error' and no 'exit'.
        target.process.once('error', resolve);
      });
      stop(target, 'BUILTIN_CLOSED');
      await gone;
    }
  };
}

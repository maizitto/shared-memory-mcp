/**
 * One preview at a time, in the background, results kept in memory for this Studio session only.
 * The model process is tracked so that closing Studio kills it and no later call can start one.
 */
import { spawn } from 'node:child_process';
import { MemoryError } from '../../src/memory/ledger.mjs';
import { claudeCliProvider } from '../preview.mjs';
import { DEFAULT_PREVIEW_MODEL, isStale, planPreview, runPreview } from '../preview-service.mjs';

const keyOf = (collection, proposalId) => `${collection}\n${proposalId}`;

export function createPreviewJobs({ model = DEFAULT_PREVIEW_MODEL, runs, count, timeoutMs, createProvider = claudeCliProvider, spawnImpl = spawn } = {}) {
  const jobs = new Map(), children = new Set();
  let running = null, closed = false;
  const trackedSpawn = (...args) => {
    if (closed) throw new Error('Studio is closing');
    const child = spawnImpl(...args);
    children.add(child);
    child.on('close', () => children.delete(child));
    child.on('error', () => children.delete(child));
    return child;
  };
  const plan = (db, principal, request) => planPreview(db, principal, { ...request, runs, count });

  return {
    model,
    plan,
    get busy() { return running !== null; },
    async start(db, principal, request) {
      if (running || closed) throw new MemoryError('PREVIEW_BUSY');
      // Taken before the first await, so that two requests cannot both start.
      const { promise: done, resolve: finish } = Promise.withResolvers();
      running = done;
      const release = () => { running = null; finish(); };
      let planned;
      try {
        planned = await plan(db, principal, request);
        if (closed) throw new MemoryError('PREVIEW_BUSY');
      } catch (error) { release(); throw error; }
      const key = keyOf(planned.collection, planned.proposal_id);
      jobs.set(key, { status: 'running' });
      (async () => runPreview(planned, { provider: createProvider({ model, timeoutMs, maxCalls: planned.max_calls, spawnImpl: trackedSpawn }) }))()
        .then(result => jobs.set(key, { status: 'done', result }),
          error => jobs.set(key, { status: 'failed', code: error?.code ?? 'PREVIEW_PROVIDER_FAILED' }))
        .finally(release);
    },
    /** What the inbox shows for a proposal. An out-of-date result is dropped, with its model text. */
    async view(db, principal, collection, proposalId) {
      const key = keyOf(collection, proposalId), job = jobs.get(key);
      if (job?.status !== 'done' || !await isStale(job.result, db, principal)) return job ?? null;
      const stale = { status: 'stale' };
      jobs.set(key, stale);
      return stale;
    },
    close() {
      closed = true;
      for (const child of children) child.kill('SIGKILL');
      return running ?? Promise.resolve();
    }
  };
}

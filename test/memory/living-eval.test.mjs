import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('living-memory eval matches docs/living-memory.md and keeps its invariants', () => {
  const run = spawnSync(process.execPath, ['--experimental-sqlite', fileURLToPath(new URL('../../evals/living-memory/run.mjs', import.meta.url)), '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

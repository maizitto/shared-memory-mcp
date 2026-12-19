import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../../scripts/soak-local.mjs', import.meta.url));

test('local soak smoke: two isolated collections and bounded JSON summary', { timeout: 30000 }, () => {
  const run = spawnSync(process.execPath, [script, '--cycles', '2', '--timeout-ms', '20000'], {
    encoding: 'utf8', timeout: 25000
  });
  assert.equal(run.status, 0, 'soak must exit successfully');
  const result = JSON.parse(run.stdout);
  assert.equal(result.kind, 'local-sqlite-mcp-soak');
  assert.deepEqual(result.counts, { cycles: 2, proposals: 6, approvals: 6, winners: 2,
    conflicts: 2, replays: 2, reads: 6, forbidden: 8, deletions: 2 });
  assert.equal(result.integrity_check, 'ok');
  assert.ok(result.duration_ms >= 0);
  assert.ok(result.parent_rss_bytes > 0);
});

test('local soak rejects paths and unbounded options', () => {
  for (const args of [['--db', '/not-used'], ['--cycles', '0'], ['--timeout-ms', '999999999']]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, '');
  }
});

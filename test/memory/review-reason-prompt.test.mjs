/** Real PTY tests for the review rejection-reason prompt (mixed-case, empty Enter, Ctrl-D interrupt, >300 chars). Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { assistantPrincipal, LOCAL_PROPOSAL_TTL_MS } from '../../local/runtime.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { MAX_REASON } from '../../local/proposal-outcomes.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
mode = sys.argv[1]
reason = sys.argv[2]
args = sys.argv[3:]
master, slave = pty.openpty()
proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = b''
def drain(wait=0.0):
    global out
    end = time.time() + wait
    while True:
        timeout = max(0.0, min(0.1, end - time.time()))
        r, _, _ = select.select([master], [], [], timeout)
        if not r:
            if time.time() >= end: break
            continue
        try: chunk = os.read(master, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
def wait_for(needle, timeout=10):
    global out
    end = time.time() + timeout
    while needle not in out and time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try: chunk = os.read(master, 4096)
            except OSError: break
            if not chunk: break
            out += chunk
    return needle in out
assert wait_for(b'[q]uit > '), out
os.write(master, b'r\r')
assert wait_for(b'Reason for the assistants'), out
if mode == 'interrupt':
    os.write(master, b'\x04')
elif mode == 'empty':
    os.write(master, b'\r')
else:
    data = reason.encode('utf-8')
    for i in range(0, len(data), 64):
        os.write(master, data[i:i+64])
    os.write(master, b'\r')
drain(0.5)
try: status = proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill(); status = 'timeout'
drain(0.2)
os.close(master)
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

async function withTempPending(count, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sm-review-pty-'));
  try {
    const dbPath = join(dir, 'memory.db');
    const keysDir = join(dir, 'keys');
    const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') };
    const db = await openLocalDb(dbPath);
    const proposals = [];
    try {
      const principal = assistantPrincipal({ client: 'fictional-assistant', collections: ['shared'] });
      for (let i = 1; i <= count; i++) {
        proposals.push(await proposeFact(db, principal, {
          collection: 'shared',
          fact_id: `aurora.note-${i}`,
          operation: 'put',
          expected_version: 0,
          content: `Fictional proposal ${i} about Aurora.`,
          source: 'fictional source'
        }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS }));
      }
    } finally { db.close(); }

    const runReview = (mode, reason = '') => {
      const result = spawnSync('python3', ['-c', PTY_SCRIPT, mode, reason, process.execPath, CLI, '--db', dbPath, '--keys-dir', keysDir, 'review'], {
        cwd: dir, encoding: 'utf8', env, timeout: 30000
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim().split('\n').at(-1));
    };

    const inspectDb = async () => {
      const check = await openLocalDb(dbPath);
      try {
        const pending = (await check.prepare('SELECT id, fact_id FROM memory_proposals ORDER BY fact_id').all()).results;
        const outcomes = (await check.prepare('SELECT proposal_id, outcome, reason FROM memory_local_proposal_outcomes ORDER BY proposal_id').all()).results;
        return { pending, outcomes };
      } finally { check.close(); }
    };

    await fn({ proposals, runReview, inspectDb });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('review reason prompt stores mixed-case reason as entered', { skip: !hasPython }, async () => {
  await withTempPending(1, async ({ proposals, runReview, inspectDb }) => {
    const reason = 'Keep It Brief For Aurora';
    const parsed = runReview('reason', reason);
    assert.equal(parsed.status, 0, parsed.output);
    assert.match(parsed.output, /rejected/);
    const state = await inspectDb();
    assert.equal(state.pending.length, 0);
    assert.equal(state.outcomes.length, 1);
    assert.equal(state.outcomes[0].proposal_id, proposals[0].proposal_id);
    assert.equal(state.outcomes[0].outcome, 'rejected');
    assert.equal(state.outcomes[0].reason, reason);
  });
});

test('review reason prompt with Enter alone rejects with no reason', { skip: !hasPython }, async () => {
  await withTempPending(1, async ({ proposals, runReview, inspectDb }) => {
    const parsed = runReview('empty');
    assert.equal(parsed.status, 0, parsed.output);
    assert.match(parsed.output, /rejected/);
    const state = await inspectDb();
    assert.equal(state.pending.length, 0);
    assert.equal(state.outcomes.length, 1);
    assert.equal(state.outcomes[0].proposal_id, proposals[0].proposal_id);
    assert.equal(state.outcomes[0].outcome, 'rejected');
    assert.equal(state.outcomes[0].reason, null);
  });
});

test('review reason prompt interrupted by Ctrl-D leaves both proposals pending and exits cleanly', { skip: !hasPython }, async () => {
  await withTempPending(2, async ({ runReview, inspectDb }) => {
    const parsed = runReview('interrupt');
    assert.equal(parsed.status, 0, parsed.output);
    assert.notEqual(parsed.status, 'timeout');
    assert.match(parsed.output, /Interrupted\. Proposal left waiting\./);
    assert.equal(parsed.output.includes('--- 2/2 ---'), false, 'review loop must stop after interruption');
    assert.equal(/ABORT_ERR|TypeError|at\s+/.test(parsed.output), false, 'must not print a stack trace');
    const state = await inspectDb();
    assert.equal(state.pending.length, 2);
    assert.equal(state.outcomes.length, 0);
  });
});

test('review reason prompt rejects a 301-character reason and leaves the proposal pending', { skip: !hasPython }, async () => {
  await withTempPending(1, async ({ runReview, inspectDb }) => {
    const tooLong = 'R'.repeat(MAX_REASON + 1);
    const parsed = runReview('reason', tooLong);
    assert.equal(parsed.status, 0, parsed.output);
    assert.match(parsed.output, /Reason not valid \(max 300 characters\)\. Proposal left waiting\./);
    const state = await inspectDb();
    assert.equal(state.pending.length, 1);
    assert.equal(state.outcomes.length, 0);
  });
});

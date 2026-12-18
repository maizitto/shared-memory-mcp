/** M09: real PTY regression for the hidden passphrase prompt (positive flow and Ctrl-C cancellation, no leak). Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const hasPython = (() => {
  if (process.platform === 'win32') return false;
  const probe = spawnSync('python3', ['-c', 'import pty; print("ok")'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.trim() === 'ok';
})();

const PTY_SCRIPT = String.raw`
import json, os, pty, select, subprocess, sys, time
mode = sys.argv[1]
args = sys.argv[2:]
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
secret = b'fictional-pty-secret-9f3a'
if mode == 'positive':
    assert wait_for(b'New key passphrase'), out
    os.write(master, secret + b'\r')
    assert wait_for(b'Repeat passphrase'), out
    os.write(master, secret + b'\r')
    drain(0.5)
    try: status = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill(); status = 'timeout'
    drain(0.2)
elif mode == 'cancel':
    assert wait_for(b'New key passphrase'), out
    os.write(master, secret)
    os.write(master, b'\x03')
    drain(0.5)
    try: status = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill(); status = 'timeout'
    drain(0.2)
print(json.dumps({'status': status, 'output': out.decode('utf-8', 'replace')}))
`;

test('M09: real PTY hidden passphrase prompt succeeds without echoing the secret', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-pty-'));
  try {
    const db = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const secret = 'fictional-pty-secret-9f3a';
    const result = spawnSync('python3', ['-c', PTY_SCRIPT, 'positive', process.execPath, CLI, '--db', db, '--keys-dir', keysDir, 'keys', 'init', '--label', 'fictional pty key'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') }, timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.equal(parsed.status, 0, parsed.output);
    assert.equal(parsed.output.includes('New key passphrase'), true);
    assert.equal(parsed.output.includes(secret), false, 'secret must not be echoed by the PTY');
    const listed = spawnSync(process.execPath, [CLI, '--db', db, '--keys-dir', keysDir, 'keys', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') } });
    assert.equal(listed.status, 0, listed.stderr);
    const keys = JSON.parse(listed.stdout);
    assert.equal(keys.length, 1);
    assert.equal(keys[0].encrypted, true);
    assert.equal(keys[0].label, 'fictional pty key');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('M09: real PTY Ctrl-C cancellation exits without echo or secret leak and creates no key', { skip: !hasPython }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-pty-'));
  try {
    const db = join(dir, 'memory.db'), keysDir = join(dir, 'keys');
    const secret = 'fictional-pty-secret-9f3a';
    const result = spawnSync('python3', ['-c', PTY_SCRIPT, 'cancel', process.execPath, CLI, '--db', db, '--keys-dir', keysDir, 'keys', 'init', '--label', 'cancelled key'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') }, timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.notEqual(parsed.status, 0);
    assert.notEqual(parsed.status, 'timeout');
    assert.equal(parsed.output.includes(secret), false, 'partially typed secret must not be echoed');
    assert.equal(parsed.output.includes('New key passphrase'), true);
    const listed = spawnSync(process.execPath, [CLI, '--db', db, '--keys-dir', keysDir, 'keys', 'list', '--json'], { encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') } });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

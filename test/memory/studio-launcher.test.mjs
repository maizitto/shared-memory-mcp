/** `shared-memory ui` wiring and the macOS double-click launcher. Shell parts run only where bash exists. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, chmod, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(root, 'bin/shared-memory.mjs');
const LAUNCHER = join(root, 'scripts/macos/Shared Memory Studio.command');
const hasBash = spawnSync('bash', ['--version']).status === 0;

test('--help lists ui and the 0.7 commands are still there', () => {
  const out = spawnSync(process.execPath, [CLI, '--help', '--all'], { encoding: 'utf8' }).stdout;
  assert.match(out, /^  ui\b.*Memory Studio/m);
  for (const cmd of ['serve', 'config', 'instructions', 'review', 'preview', 'set', 'history', 'import', 'facts', 'search', 'reindex', 'export', 'status', 'doctor', 'changes', 'context', 'purge']) {
    assert.match(out, new RegExp(`^  ${cmd}\\b`, 'm'), cmd);
  }
  assert.match(out, /review --web/);
});

test('ui needs an interactive terminal and exits 2 without one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-cli-'));
  try {
    const res = spawnSync(process.execPath, [CLI, 'ui', '--db', join(dir, 'm.db'), '--no-open'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /needs an interactive terminal/);
    assert.equal(res.stdout, '');
    assert.equal(spawnSync('ls', [dir], { encoding: 'utf8' }).stdout.trim(), '', 'no database is created before the terminal check');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('launcher is executable, portable and free of personal paths', async () => {
  const text = await readFile(LAUNCHER, 'utf8');
  assert.match(text, /^#!\/bin\/bash\n/);
  assert.ok((await stat(LAUNCHER)).mode & 0o111, 'executable bit');
  assert.doesNotMatch(text, /\/Users\/|\/home\/|\.shared-memory-mcp|osascript.*password/);
  assert.match(text, /exec "\$NODE" "\$BIN" ui "\$@"/);
  assert.doesNotMatch(text, /npm |curl|wget|brew install|sudo|rm -|\.app|notariz/i);
});

test('launcher passes bash syntax check', { skip: !hasBash }, () => {
  const res = spawnSync('bash', ['-n', LAUNCHER], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});

async function sandbox({ nodeVersion }) {
  const base = await mkdtemp(join(tmpdir(), 'studio launcher '));
  const repo = join(base, 'My Repo');
  await mkdir(join(repo, 'scripts/macos'), { recursive: true });
  await mkdir(join(repo, 'bin'), { recursive: true });
  const launcher = join(repo, 'scripts/macos/Shared Memory Studio.command');
  await copyFile(LAUNCHER, launcher);
  await chmod(launcher, 0o755);
  await writeFile(join(repo, 'bin/shared-memory.mjs'), '// stub\n');
  const fakebin = join(base, 'fake bin');
  await mkdir(fakebin);
  const log = join(base, 'args.log');
  if (nodeVersion) {
    await writeFile(join(fakebin, 'node'), `#!/bin/sh\nif [ "$1" = "-p" ]; then echo "${nodeVersion}"; exit 0; fi\nprintf '%s\\n' "$@" > "${log}"\n`, { mode: 0o755 });
  }
  const run = (args = [], env = {}) => spawnSync('bash', [launcher, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: base,
    env: { PATH: `${fakebin}:/usr/bin:/bin`, HOME: base, SM_STUDIO_NO_DIALOG: '1', SM_STUDIO_NODE_FALLBACKS: '', ...env }
  });
  return { base, repo, log, run, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test('launcher runs `ui` through Node from a folder with spaces and forwards arguments', { skip: !hasBash }, async () => {
  const box = await sandbox({ nodeVersion: '22.22.2' });
  try {
    const res = box.run(['--no-open', '--db', 'a b.db']);
    assert.equal(res.status, 0, res.stderr);
    const args = (await readFile(box.log, 'utf8')).split('\n').filter(Boolean);
    assert.equal(args[0], join(await (await import('node:fs/promises')).realpath(box.repo), 'bin/shared-memory.mjs'));
    assert.deepEqual(args.slice(1), ['ui', '--no-open', '--db', 'a b.db']);
  } finally { await box.cleanup(); }
});

test('launcher follows a symlink to itself and still finds the repository', { skip: !hasBash }, async () => {
  const box = await sandbox({ nodeVersion: '24.1.0' });
  try {
    const link = join(box.base, 'Studio link.command');
    const { symlink } = await import('node:fs/promises');
    await symlink(join(box.repo, 'scripts/macos/Shared Memory Studio.command'), link);
    const res = spawnSync('bash', [link], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${join(box.base, 'fake bin')}:/usr/bin:/bin`, SM_STUDIO_NO_DIALOG: '1' } });
    assert.equal(res.status, 0, res.stderr);
    assert.match(await readFile(box.log, 'utf8'), /\nui\n$/);
  } finally { await box.cleanup(); }
});

test('launcher refuses old Node versions and accepts the supported ones', { skip: !hasBash }, async () => {
  for (const [version, ok] of [['21.7.0', false], ['22.15.9', false], ['22.16.0', true], ['23.10.0', false], ['23.11.0', true], ['24.0.0', true], ['26.1.0', true], ['abc', false]]) {
    const box = await sandbox({ nodeVersion: version });
    try {
      const res = box.run([]);
      assert.equal(res.status === 0, ok, `${version}: ${res.stderr}`);
      if (!ok) assert.match(res.stderr, /too old|Could not read/);
    } finally { await box.cleanup(); }
  }
});

test('launcher explains a missing Node and changes nothing', { skip: !hasBash }, async () => {
  const box = await sandbox({ nodeVersion: null });
  try {
    const res = box.run([]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Node\.js was not found/);
    assert.match(res.stderr, /nodejs\.org/);
    await assert.rejects(stat(box.log));
  } finally { await box.cleanup(); }
});

test('launcher reports a misplaced copy instead of guessing', { skip: !hasBash }, async () => {
  const box = await sandbox({ nodeVersion: '22.22.2' });
  try {
    await rm(join(box.repo, 'bin/shared-memory.mjs'));
    const res = box.run([]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Cannot find bin\/shared-memory\.mjs/);
  } finally { await box.cleanup(); }
});

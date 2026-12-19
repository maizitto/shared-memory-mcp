import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeVersionSupported } from '../../local/status.mjs';

const root = new URL('../../', import.meta.url);
const text = path => readFile(new URL(path, root), 'utf8');
const BIN = new URL('bin/shared-memory.mjs', root).href;
const COMMAND = 'scripts/macos/Shared Memory Studio.command';

const REJECT = ['16.14.0', '20.18.0', '21.7.0', '22.15.1', '23.10.0'];
const ACCEPT = ['22.16.0', '22.22.2', '23.11.0', '24.0.0', '25.1.0'];

// Runs the inline CLI preflight with an injected process.versions.node. Exit 1 means rejected.
function binGate(version) {
  const script = `Object.defineProperty(process.versions,"node",{value:${JSON.stringify(version)}});`
    + `await import(${JSON.stringify(BIN)});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', '--help'], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}

// Runs the .command launcher with a fake `node` on PATH that reports the given version.
async function commandGate(version) {
  const dir = await mkdtemp(join(tmpdir(), 'node-gate-'));
  try {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const fake = join(bin, 'node');
    await writeFile(fake, `#!/bin/sh\nif [ "$1" = "-p" ]; then echo ${version}; exit 0; fi\necho ran "$@"\nexit 0\n`);
    await chmod(fake, 0o755);
    const result = spawnSync('bash', [fileURLToPath(new URL(COMMAND, root))], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, SM_STUDIO_NO_DIALOG: '1', HOME: dir }
    });
    return { status: result.status, stderr: result.stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('status gate rejects versions below the 22.16 / 23.11 floors', () => {
  for (const version of REJECT) assert.equal(nodeVersionSupported(version), false, version);
  assert.equal(nodeVersionSupported('not-a-version'), false);
});

test('status gate accepts 22.16+, 23.11+ and 24+', () => {
  for (const version of ACCEPT) assert.equal(nodeVersionSupported(version), true, version);
});

test('CLI preflight enforces the same boundaries', () => {
  for (const version of REJECT) {
    const result = binGate(version);
    assert.equal(result.status, 1, `${version}: ${result.stderr}`);
    assert.match(result.stderr, /needs Node 22\.16\+ \(22\.x\), 23\.11\+ \(23\.x\) or 24\+/);
  }
  for (const version of ACCEPT) {
    const result = binGate(version);
    assert.equal(result.status, 0, `${version}: ${result.stderr}`);
  }
});

test('macOS Studio launcher enforces the same boundaries', async () => {
  for (const version of REJECT) {
    const result = await commandGate(version);
    assert.equal(result.status, 1, `${version}: ${result.stderr}`);
    assert.match(result.stderr, /too old/);
  }
  for (const version of ACCEPT) {
    const result = await commandGate(version);
    assert.equal(result.status, 0, `${version}: ${result.stderr}`);
  }
});

test('every location encodes the same 22.16 / 23.11 floor', async () => {
  const pkg = JSON.parse(await text('package.json'));
  assert.equal(pkg.engines.node, '^22.16.0 || >=23.11.0');

  const bin = await text('bin/shared-memory.mjs');
  const status = await text('local/status.mjs');
  const command = await text(COMMAND);

  for (const [name, source] of [['bin/shared-memory.mjs', bin], ['local/status.mjs', status]]) {
    assert.equal(/major === 22 && minor < (\d+)/.exec(source)?.[1], '16', `${name} 22.x floor`);
    assert.equal(/major === 23 && minor < (\d+)/.exec(source)?.[1], '11', `${name} 23.x floor`);
    assert.match(source, /major < 22 \|\|/, `${name} rejects older majors`);
    assert.match(source, /22\.16[^\n]*23\.11[^\n]*24/, `${name} floor message`);
  }

  assert.equal(/"\$MAJOR" -eq 22 \] && \[ "\$MINOR" -lt (\d+) \]/.exec(command)?.[1], '16', 'command 22.x floor');
  assert.equal(/"\$MAJOR" -eq 23 \] && \[ "\$MINOR" -lt (\d+) \]/.exec(command)?.[1], '11', 'command 23.x floor');
  assert.match(command, /Node 22\.16\+, 23\.11\+ or 24\+/, 'command floor message');
});

/** Cloud config generator: offline, no secrets, no deployment. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildConfig, nextSteps } from '../../scripts/init.mjs';
import { inspectConfig } from '../../scripts/doctor.mjs';

const template = JSON.parse(await readFile(new URL('../../config/wrangler.example.json', import.meta.url), 'utf8'));
const full = { name: 'my-memory', databaseId: '11111111-2222-3333-4444-555555555555', origin: 'https://memory.example.org', githubOwnerId: '4242', githubClientId: 'Iv1.fictional', workersDev: false };

test('a fully specified configuration passes the offline check and stays disabled until the operator enables it', () => {
  const config = buildConfig(template, full), check = inspectConfig(config);
  assert.deepEqual(check.errors, []);
  assert.equal(check.ok, true);
  assert.equal(config.vars.MEMORY_ENABLED, 'false');
  assert.deepEqual(check.github_exact_callbacks_to_check, ['https://memory.example.org/review/github/callback']);
  assert.equal(JSON.stringify(config).match(/secret|token|password/gi), null);
});

test('missing values stay visible placeholders that the check reports', () => {
  const check = inspectConfig(buildConfig(template, { name: 'my-memory' }));
  assert.equal(check.ok, false);
  assert.ok(check.errors.includes('database_binding_or_placeholder'));
  assert.ok(check.errors.includes('configuration_placeholders_remain'));
});

test('rate-limit namespaces are random per run and distinct', () => {
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const [a, b] = buildConfig(template, full).ratelimits.map(r => r.namespace_id);
    assert.notEqual(a, b); seen.add(a);
  }
  assert.ok(seen.size > 1);
});

test('the printed steps use the real names and make deployment explicit', () => {
  const text = nextSteps(buildConfig(template, full), 'config/worker.local.json');
  assert.match(text, /d1 create my-memory/);
  assert.match(text, /https:\/\/memory\.example\.org\/review\/github\/callback/);
  assert.match(text, /secret put GITHUB_CLIENT_SECRET/);
  assert.match(text, /Set MEMORY_ENABLED to "true".*then deploy/);
});

test('the command refuses bad input, outside paths and overwriting', () => {
  const script = fileURLToPath(new URL('../../scripts/init.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  assert.notEqual(run().status, 0);
  assert.match(run('--name', 'x', '--database-id', 'nope').stderr, /UUID/);
  assert.match(run('--name', 'x', '--origin', 'http://insecure.example').stderr, /https origin/);
  assert.match(run('--name', 'x', '--out', '/tmp/evil.json').stderr, /config\/NAME\.local\.json/);
  assert.match(run('--name', 'x', '--out', 'config/../escape.local.json').stderr, /config\/NAME\.local\.json/);
  assert.match(run('--name', 'x', '--out', 'config/sub/dir.local.json').stderr, /config\/NAME\.local\.json/);
});

test('it writes a private file once and refuses to overwrite it without --force', async () => {
  const { rm, stat } = await import('node:fs/promises');
  const out = 'config/init-test.local.json', file = fileURLToPath(new URL('../../' + out, import.meta.url));
  const script = fileURLToPath(new URL('../../scripts/init.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, '--name', 'my-memory', '--out', out, ...args], { encoding: 'utf8' });
  try {
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Nothing was sent to Cloudflare/);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.match(run().stderr, /exists; use --force/);
    assert.equal(run('--force').status, 0);
  } finally { await rm(file, { force: true }); }
});

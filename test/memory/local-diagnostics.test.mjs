/** 0.9.6 local self-test CLI: explicit diagnostic, in-memory fixture, no user DB/keystore/network, stable JSON, isolated HOME. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { handleLine } from '../../local/runtime.mjs';
import {
  LOCAL_SELF_TEST_DOES_NOT_CHECK, LOCAL_SELF_TEST_REQUIRED_TOOLS, SELF_TEST_SCHEMA,
  localSelfTestText, nodeVersionSupported, runLocalSelfTest, selfTestExitCode
} from '../../local/status.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const CHECK_NAMES = ['node_runtime', 'sqlite_in_memory', 'local_mcp_init', 'required_tools', 'proposal_smoke'];
const SECRET_PASSPHRASE = 'fictional-passphrase-marker-4b1d';
const SECRET_TOKEN = 'fictional-sync-token-marker-9a7e';
const SECRET_OLLAMA_HOST = 'https://fixture.invalid';
const hasNoSqliteFlag = spawnSync(process.execPath, ['--no-experimental-sqlite', '-e', '0'], { encoding: 'utf8' }).status === 0;
const hasRegisterHooks = await import('node:module').then(mod => typeof mod.registerHooks === 'function');
const hookPreload = condition => 'data:text/javascript,' + encodeURIComponent(
  `import{registerHooks}from"node:module";registerHooks({resolve(specifier,context,nextResolve){if(${condition})throw Object.assign(new Error("fictional missing application module"),{code:"ERR_MODULE_NOT_FOUND"});return nextResolve(specifier,context);}});`
);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-diagnostics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), tmp = join(dir, 'tmp');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home, USERPROFILE: home,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp
  };
  return { dir, home, tmp, env };
}

function runCli(args, { cwd, env, extraEnv = {} }) {
  return spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args], {
    encoding: 'utf8', cwd, env: { ...env, ...extraEnv }, timeout: 30000
  });
}

function assertNoLeak(output, values) {
  for (const value of values) {
    assert.equal(output.includes(value), false, `output leaked ${value}`);
  }
  assert.doesNotMatch(output, /(?:^|\n)\s+at\s+\S+/, 'output contained a stack frame');
  assert.doesNotMatch(output, /Error:\s/, 'output contained an error/stack');
}

test('self-test help is explicit and version compatibility matches the CLI preflight', t => {
  const { dir, home, tmp, env } = fixture(t);
  const help = runCli(['self-test', '--help'], { cwd: dir, env, extraEnv: { SHARED_MEMORY_DB: join(dir, 'hidden', 'memory.db'), SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE } });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: shared-memory self-test \[--json\]/);
  assert.match(help.stdout, /never opens or creates your memory database or keystore/);
  assert.match(help.stdout, /does not\s+check your database contents, client connections or cloud deployment/);
  assert.equal(help.stderr, '');
  assertNoLeak(help.stdout + help.stderr, [dir, home, tmp, SECRET_PASSPHRASE]);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
  assert.equal(existsSync(join(dir, 'hidden')), false);

  const globalHelp = runCli(['--help'], { cwd: dir, env });
  assert.equal(globalHelp.status, 0, globalHelp.stderr);
  assert.match(globalHelp.stdout, /self-test \[--json\]/);

  assert.equal(nodeVersionSupported('22.15.9'), false);
  assert.equal(nodeVersionSupported('22.16.0'), true);
  assert.equal(nodeVersionSupported('23.10.9'), false);
  assert.equal(nodeVersionSupported('23.11.0'), true);
  assert.equal(nodeVersionSupported('24.0.0'), true);
  assert.equal(nodeVersionSupported('21.9.0'), false);
  assert.equal(nodeVersionSupported('v22.16.0'), true);
  assert.equal(nodeVersionSupported('not-a-version'), false);
});

test('self-test --json passes with an isolated HOME, hostile settings and no filesystem or secret trace', t => {
  const { dir, home, tmp, env } = fixture(t);
  const operationalDir = join(dir, 'operational');
  mkdirSync(operationalDir, { mode: 0o700 });
  const sentinelDb = join(operationalDir, 'memory.db');
  const sentinelText = 'fictional sentinel; not a SQLite file and must not be touched';
  writeFileSync(sentinelDb, sentinelText, { mode: 0o600 });
  const memoryHome = join(dir, 'memory-home-must-not-exist');
  const keysDir = join(dir, 'keys-must-not-exist');
  const extraEnv = {
    SHARED_MEMORY_HOME: memoryHome,
    SHARED_MEMORY_DB: sentinelDb,
    SHARED_MEMORY_KEYS_DIR: keysDir,
    SHARED_MEMORY_ATTESTATION: 'strict',
    SHARED_MEMORY_OLLAMA_MODEL: 'fictional-model',
    SHARED_MEMORY_OLLAMA_HOST: SECRET_OLLAMA_HOST,
    SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE,
    SHARED_MEMORY_SYNC_TOKEN: SECRET_TOKEN
  };
  const beforeEntries = readdirSync(dir).sort();
  const beforeOperational = readdirSync(operationalDir).sort();

  const res = runCli(['self-test', '--json'], { cwd: dir, env, extraEnv });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  const output = JSON.parse(res.stdout);
  assert.equal(output.schema, SELF_TEST_SCHEMA);
  assert.equal(output.scope, 'local-runtime-in-memory-fixture');
  assert.equal(output.ok, true);
  assert.deepEqual(output.checks, CHECK_NAMES.map(name => ({ name, ok: true, skipped: false, code: 'OK' })));
  assert.deepEqual(output.suggestions, []);
  assert.deepEqual(output.does_not_check, [...LOCAL_SELF_TEST_DOES_NOT_CHECK]);
  assert.equal(output.wrote_files, false);
  assert.equal(output.used_network, false);

  const combined = res.stdout + res.stderr;
  assertNoLeak(combined, [dir, home, tmp, sentinelDb, operationalDir, memoryHome, keysDir, SECRET_PASSPHRASE, SECRET_TOKEN, SECRET_OLLAMA_HOST, 'SHARED_MEMORY_']);
  assert.doesNotMatch(combined, /user_memory_database.*healthy|database.*ok/i, 'must not claim user database health');
  assert.equal(readFileSync(sentinelDb, 'utf8'), sentinelText);
  assert.deepEqual(readdirSync(operationalDir).sort(), beforeOperational);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
  assert.equal(existsSync(memoryHome), false);
  assert.equal(existsSync(keysDir), false);
  assert.deepEqual(readdirSync(dir).sort(), beforeEntries);

  const plain = runCli(['self-test'], { cwd: dir, env, extraEnv });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, '');
  assert.match(plain.stdout, /Result: PASSED/);
  assert.match(plain.stdout, /This does not check your memory database, keystore, client connections or cloud deployment/);
  assert.match(plain.stdout, /node_runtime: ok/);
  assertNoLeak(plain.stdout + plain.stderr, [dir, home, tmp, SECRET_PASSPHRASE, SECRET_TOKEN, SECRET_OLLAMA_HOST, 'SHARED_MEMORY_']);
  assert.deepEqual(readdirSync(dir).sort(), beforeEntries);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
});

test('self-test refuses database, keystore, collection, network and positional overrides before opening anything', t => {
  const { dir, home, tmp, env } = fixture(t);
  const secretPath = join(dir, 'secret-operational.sqlite');
  const cases = [
    ['--db', secretPath], ['--keys-dir', join(dir, 'secret-keys')], ['--collection', 'other'],
    ['--attestation', 'off'], ['--ollama', 'fictional-model'], ['--ollama-host', SECRET_OLLAMA_HOST],
    ['--demo'], ['--strict'], ['--source', 'fictional'], ['--client', 'fictional'],
    ['--json', '--db', secretPath], ['--help', '--db', secretPath], ['unexpected-positional']
  ];
  const preexisting = readdirSync(dir).sort();
  for (const extraArgs of cases) {
    const before = readdirSync(dir).sort();
    const res = runCli(['self-test', ...extraArgs], {
      cwd: dir, env,
      extraEnv: {
        SHARED_MEMORY_DB: join(dir, 'nested-must-not-exist', 'memory.db'),
        SHARED_MEMORY_KEYS_DIR: join(dir, 'keys-must-not-exist'),
        SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE
      }
    });
    assert.equal(res.status, 2, `${extraArgs.join(' ')}: ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /self-test accepts only --json/);
    assertNoLeak(res.stdout + res.stderr, [dir, secretPath, SECRET_PASSPHRASE, SECRET_OLLAMA_HOST, 'SHARED_MEMORY_']);
    assert.equal(existsSync(secretPath), false);
    assert.equal(existsSync(join(dir, 'secret-keys')), false);
    assert.equal(existsSync(join(dir, 'nested-must-not-exist')), false);
    assert.equal(existsSync(join(dir, 'keys-must-not-exist')), false);
    assert.deepEqual(readdirSync(home), []);
    assert.deepEqual(readdirSync(tmp), []);
    assert.deepEqual(readdirSync(dir).sort(), before);
  }
  assert.deepEqual(readdirSync(dir).sort(), preexisting);

  for (const malformedArgs of [['--unknown-option'], ['--db']]) {
    const res = runCli(['self-test', ...malformedArgs], { cwd: dir, env, extraEnv: { SHARED_MEMORY_DB: secretPath, SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE } });
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Invalid self-test options/);
    assertNoLeak(res.stdout + res.stderr, [dir, secretPath, SECRET_PASSPHRASE, 'SHARED_MEMORY_']);
  }
  assert.equal(existsSync(secretPath), false);
  assert.deepEqual(readdirSync(dir).sort(), preexisting);
});

test('self-test reports unsupported Node.js as stable JSON or plain text without touching disk', t => {
  const { dir, home, tmp, env } = fixture(t);
  const sentinelDir = join(dir, 'operational');
  mkdirSync(sentinelDir);
  const sentinelDb = join(sentinelDir, 'memory.db');
  writeFileSync(sentinelDb, 'fictional sentinel that must stay untouched', { mode: 0o600 });
  const extraEnv = {
    SHARED_MEMORY_DB: sentinelDb, SHARED_MEMORY_KEYS_DIR: join(dir, 'keys-must-not-exist'),
    SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE
  };
  const preload = 'data:text/javascript,' + encodeURIComponent('Object.defineProperty(process.versions,"node",{value:"22.15.0"})');
  const before = readdirSync(dir).sort();
  const jsonRun = spawnSync(process.execPath, ['--experimental-sqlite', '--import', preload, CLI, 'self-test', '--json'], {
    encoding: 'utf8', cwd: dir, env: { ...env, ...extraEnv }, timeout: 30000
  });
  assert.equal(jsonRun.status, 1, jsonRun.stderr);
  const output = JSON.parse(jsonRun.stdout);
  assert.equal(output.schema, SELF_TEST_SCHEMA);
  assert.equal(output.ok, false);
  assert.deepEqual(output.checks, [
    { name: 'node_runtime', ok: false, skipped: false, code: 'NODE_UNSUPPORTED' },
    ...CHECK_NAMES.slice(1).map(name => ({ name, ok: false, skipped: true, code: 'SKIPPED' }))
  ]);
  assert.equal(output.suggestions.length, 1);
  assert.match(output.suggestions[0], /Node\.js 22\.16/);
  assert.deepEqual(output.does_not_check, [...LOCAL_SELF_TEST_DOES_NOT_CHECK]);
  assert.equal(output.wrote_files, false);
  assert.equal(output.used_network, false);
  assertNoLeak(jsonRun.stdout + jsonRun.stderr, [dir, home, tmp, sentinelDb, SECRET_PASSPHRASE, 'SHARED_MEMORY_']);
  assert.equal(readFileSync(sentinelDb, 'utf8'), 'fictional sentinel that must stay untouched');

  const plainRun = spawnSync(process.execPath, ['--experimental-sqlite', '--import', preload, CLI, 'self-test'], {
    encoding: 'utf8', cwd: dir, env: { ...env, ...extraEnv }, timeout: 30000
  });
  assert.equal(plainRun.status, 1);
  assert.match(plainRun.stdout, /node_runtime: FAILED \(NODE_UNSUPPORTED\)/);
  assert.match(plainRun.stdout, /Result: FAILED/);
  assert.match(plainRun.stdout, /What to do:/);
  assert.match(plainRun.stdout, /Install Node\.js 22\.16/);
  assertNoLeak(plainRun.stdout + plainRun.stderr, [dir, home, tmp, sentinelDb, SECRET_PASSPHRASE]);
  assert.deepEqual(readdirSync(dir).sort(), before);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
  assert.equal(existsSync(join(dir, 'keys-must-not-exist')), false);
});

test('self-test CLI returns stable SQLITE_UNAVAILABLE JSON when node:sqlite is disabled', { skip: !hasNoSqliteFlag }, t => {
  const { dir, home, tmp, env } = fixture(t);
  const extraEnv = {
    SHARED_MEMORY_DB: join(dir, 'must-not-exist', 'memory.db'),
    SHARED_MEMORY_KEYS_DIR: join(dir, 'keys-must-not-exist'),
    SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE
  };
  const preexisting = readdirSync(dir).sort();
  const res = spawnSync(process.execPath, ['--no-experimental-sqlite', CLI, 'self-test', '--json'], {
    encoding: 'utf8', cwd: dir, env: { ...env, ...extraEnv }, timeout: 30000
  });
  assert.equal(res.status, 1, res.stderr);
  assert.equal(res.stderr, '');
  const output = JSON.parse(res.stdout);
  assert.equal(output.schema, SELF_TEST_SCHEMA);
  assert.equal(output.ok, false);
  assert.deepEqual(output.checks, [
    { name: 'node_runtime', ok: true, skipped: false, code: 'OK' },
    { name: 'sqlite_in_memory', ok: false, skipped: false, code: 'SQLITE_UNAVAILABLE' },
    ...CHECK_NAMES.slice(2).map(name => ({ name, ok: false, skipped: true, code: 'SKIPPED' }))
  ]);
  assert.equal(output.suggestions.length, 1);
  assert.match(output.suggestions[0], /SQLite/);
  assert.deepEqual(output.does_not_check, [...LOCAL_SELF_TEST_DOES_NOT_CHECK]);
  assert.equal(output.wrote_files, false);
  assert.equal(output.used_network, false);
  assertNoLeak(res.stdout + res.stderr, [dir, home, tmp, SECRET_PASSPHRASE, 'SHARED_MEMORY_', 'node:sqlite']);
  assert.equal(existsSync(join(dir, 'must-not-exist')), false);
  assert.equal(existsSync(join(dir, 'keys-must-not-exist')), false);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
  assert.deepEqual(readdirSync(dir).sort(), preexisting);
});

test('self-test fails safely when a required application module is missing and does not load unrelated CLI modules', { skip: !hasRegisterHooks }, t => {
  const { dir, home, tmp, env } = fixture(t);
  const extraEnv = {
    SHARED_MEMORY_DB: join(dir, 'must-not-exist', 'memory.db'),
    SHARED_MEMORY_KEYS_DIR: join(dir, 'keys-must-not-exist'),
    SHARED_MEMORY_KEY_PASSPHRASE: SECRET_PASSPHRASE
  };
  const preexisting = readdirSync(dir).sort();
  const missingStatus = spawnSync(process.execPath, [
    '--experimental-sqlite', '--import', hookPreload('specifier.endsWith("/local/status.mjs")'), CLI, 'self-test', '--json'
  ], { encoding: 'utf8', cwd: dir, env: { ...env, ...extraEnv }, timeout: 30000 });
  assert.equal(missingStatus.status, 1, missingStatus.stderr);
  const failed = JSON.parse(missingStatus.stdout);
  assert.equal(failed.schema, SELF_TEST_SCHEMA);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.checks, [
    { name: 'node_runtime', ok: true, skipped: false, code: 'OK' },
    { name: 'sqlite_in_memory', ok: false, skipped: true, code: 'SKIPPED' },
    { name: 'local_mcp_init', ok: false, skipped: false, code: 'MCP_INIT_FAILED' },
    ...CHECK_NAMES.slice(3).map(name => ({ name, ok: false, skipped: true, code: 'SKIPPED' }))
  ]);
  assert.match(failed.suggestions.join(' '), /local MCP server/);
  assertNoLeak(missingStatus.stdout + missingStatus.stderr, [dir, home, tmp, SECRET_PASSPHRASE, 'SHARED_MEMORY_', 'fictional missing application module']);

  const unrelatedMissing = spawnSync(process.execPath, [
    '--experimental-sqlite', '--import', hookPreload('specifier.endsWith("/local/config.mjs")'), CLI, 'self-test', '--json'
  ], { encoding: 'utf8', cwd: dir, env: { ...env, ...extraEnv }, timeout: 30000 });
  assert.equal(unrelatedMissing.status, 0, unrelatedMissing.stderr);
  const passed = JSON.parse(unrelatedMissing.stdout);
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.checks, CHECK_NAMES.map(name => ({ name, ok: true, skipped: false, code: 'OK' })));
  assertNoLeak(unrelatedMissing.stdout + unrelatedMissing.stderr, [dir, home, tmp, SECRET_PASSPHRASE, 'SHARED_MEMORY_']);
  assert.equal(existsSync(join(dir, 'must-not-exist')), false);
  assert.equal(existsSync(join(dir, 'keys-must-not-exist')), false);
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(tmp), []);
  assert.deepEqual(readdirSync(dir).sort(), preexisting);
});

test('self-test command detection ignores option values named self-test and leaves normal CLI behavior intact', t => {
  const { dir, env } = fixture(t);
  const normalHelp = runCli(['--db', 'self-test', '--help'], { cwd: dir, env });
  assert.equal(normalHelp.status, 0, normalHelp.stderr);
  assert.match(normalHelp.stdout, /^shared-memory: memory your assistants can read and propose to/);
  assert.doesNotMatch(normalHelp.stdout, /^Usage: shared-memory self-test/m);
  assert.equal(existsSync(join(dir, 'self-test')), false);

  const parseFailure = runCli(['--db', 'self-test', '--unknown-option'], { cwd: dir, env });
  assert.equal(parseFailure.status, 1);
  assert.equal(parseFailure.stdout, '');
  assert.match(parseFailure.stderr, /Unknown option/);
  assert.match(parseFailure.stderr, /shared-memory: memory your assistants can read and propose to/);
  assert.doesNotMatch(parseFailure.stderr, /Invalid self-test options/);
  assert.equal(existsSync(join(dir, 'self-test')), false);

  const optionBeforeCommand = runCli(['--json', 'self-test'], { cwd: dir, env });
  assert.equal(optionBeforeCommand.status, 0, optionBeforeCommand.stderr);
  assert.equal(JSON.parse(optionBeforeCommand.stdout).ok, true);

  const preload = 'data:text/javascript,' + encodeURIComponent('Object.defineProperty(process.versions,"node",{value:"22.15.0"})');
  const unsupportedNormal = spawnSync(process.execPath, ['--experimental-sqlite', '--import', preload, CLI, '--db', 'self-test', '--help'], {
    encoding: 'utf8', cwd: dir, env, timeout: 30000
  });
  assert.equal(unsupportedNormal.status, 1);
  assert.equal(unsupportedNormal.stdout, '');
  assert.match(unsupportedNormal.stderr, /shared-memory needs Node 22\.16/);
  assert.doesNotMatch(unsupportedNormal.stderr, /NODE_UNSUPPORTED|Usage: shared-memory self-test/);
});

test('self-test uses only an in-memory SQLite fixture and keeps the fictional proposal pending', async () => {
  const paths = [];
  const result = await runLocalSelfTest({
    openDatabase: async path => { paths.push(path); return openLocalDb(path); }
  });
  assert.deepEqual(paths, [':memory:']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map(entry => entry.name), CHECK_NAMES);
  assert.equal(selfTestExitCode(result), 0);
  assert.deepEqual(result.suggestions, []);
  assert.deepEqual(result.does_not_check, [...LOCAL_SELF_TEST_DOES_NOT_CHECK]);
  assert.equal(LOCAL_SELF_TEST_REQUIRED_TOOLS.includes('propose_fact'), true);
  assert.equal(LOCAL_SELF_TEST_REQUIRED_TOOLS.includes('search_facts'), true);
});

test('self-test reports runtime incompatibility, SQLite failure and MCP mismatches with stable codes and no stack', async () => {
  let opened = false;
  const incompatible = await runLocalSelfTest({
    nodeVersion: '22.15.0',
    openDatabase: async () => { opened = true; throw new Error('must not open'); }
  });
  assert.equal(opened, false);
  assert.equal(incompatible.ok, false);
  assert.deepEqual(incompatible.checks[0], { name: 'node_runtime', ok: false, skipped: false, code: 'NODE_UNSUPPORTED' });
  assert.ok(incompatible.checks.slice(1).every(entry => entry.skipped === true && entry.code === 'SKIPPED'));
  assert.equal(selfTestExitCode(incompatible), 1);
  assert.match(localSelfTestText(incompatible), /NODE_UNSUPPORTED/);

  const sqliteFailure = await runLocalSelfTest({
    openDatabase: async () => { throw new Error('EACCES /secret/path at stack'); }
  });
  assert.equal(sqliteFailure.ok, false);
  assert.deepEqual(sqliteFailure.checks[0], { name: 'node_runtime', ok: true, skipped: false, code: 'OK' });
  assert.deepEqual(sqliteFailure.checks[1], { name: 'sqlite_in_memory', ok: false, skipped: false, code: 'SQLITE_UNAVAILABLE' });
  assert.ok(sqliteFailure.checks.slice(2).every(entry => entry.skipped === true && entry.code === 'SKIPPED'));
  assert.ok(sqliteFailure.suggestions.length >= 1);
  assert.match(sqliteFailure.suggestions.join(' '), /SQLite/);
  assert.doesNotMatch(JSON.stringify(sqliteFailure), /secret\/path|EACCES/);
  const failureText = localSelfTestText(sqliteFailure);
  assert.match(failureText, /Result: FAILED/);
  assert.match(failureText, /What to do:/);
  assert.doesNotMatch(failureText, /secret\/path|EACCES|at stack/);
  assert.equal(selfTestExitCode(sqliteFailure), 1);

  const missingTool = await runLocalSelfTest({
    handle: async (line, context, options) => {
      const message = JSON.parse(line);
      if (message.method === 'tools/list') {
        const reply = JSON.parse(await handleLine(line, context, options));
        reply.result.tools = reply.result.tools.filter(tool => tool.name !== 'search_facts');
        return JSON.stringify(reply);
      }
      return handleLine(line, context, options);
    }
  });
  assert.equal(missingTool.ok, false);
  assert.deepEqual(missingTool.checks[3], { name: 'required_tools', ok: false, skipped: false, code: 'REQUIRED_TOOLS_MISSING' });
  assert.deepEqual(missingTool.checks[4], { name: 'proposal_smoke', ok: false, skipped: true, code: 'SKIPPED' });
  assert.match(missingTool.suggestions.join(' '), /required MCP tools/);
  assert.equal(selfTestExitCode(missingTool), 1);

  const proposalMismatch = await runLocalSelfTest({
    handle: async (line, context, options) => {
      const message = JSON.parse(line);
      if (message.method === 'tools/call' && message.params?.name === 'propose_fact') {
        return JSON.stringify({ jsonrpc: '2.0', id: message.id,
          result: { isError: false, structuredContent: { status: 'stored', proposal_id: 'fictional', digest: '0'.repeat(64) } } });
      }
      return handleLine(line, context, options);
    }
  });
  assert.equal(proposalMismatch.ok, false);
  assert.deepEqual(proposalMismatch.checks[4], { name: 'proposal_smoke', ok: false, skipped: false, code: 'PROPOSAL_SMOKE_FAILED' });
  assert.match(proposalMismatch.suggestions.join(' '), /fictional test proposal/i);
  assert.equal(selfTestExitCode(proposalMismatch), 1);
});

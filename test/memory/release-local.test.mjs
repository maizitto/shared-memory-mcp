/** Local 0.9.5 release-readiness command: fixed gates, fail-closed summary and fake-runner mechanics only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GATES, assertNoUnexpectedLifecycleScripts, baseSummary, buildGateEnv, parsePorcelainStatus,
  runReleaseLocal, serializeSummary
} from '../../scripts/check-release-local.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const versions = () => ({
  node: 'v22.22.2', npm: '10.9.7', git: '2.45.2', package: '0.9.0', wrangler: '4.158.0'
});
const cleanState = () => ({
  head: 'a'.repeat(40), state: 'clean', dirty: false, clean: true,
  counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
});
const dirtyState = () => ({
  head: 'a'.repeat(40), state: 'dirty', dirty: true, clean: false,
  counts: { total: 2, staged: 1, unstaged: 0, untracked: 1, conflicts: 0 }
});
const pass = () => ({ exitCode: 0, signal: null, error: null });

test('release-local fixes the AGENTS and package gate sequence without recursion', () => {
  assert.deepEqual(GATES.map(gate => gate.id), [
    'test', 'test_workerd', 'demo', 'demo_scenarios', 'eval_check',
    'build', 'check', 'check_package', 'git_diff_check', 'git_diff_cached_check'
  ]);
  assert.ok(Object.isFrozen(GATES));
  for (const gate of GATES) {
    assert.ok(Object.isFrozen(gate) && Object.isFrozen(gate.args));
    assert.ok(Array.isArray(gate.args) && gate.args.every(arg => typeof arg === 'string'));
    assert.equal(gate.args.includes('check:release-local'), false, 'no recursive gate');
    assert.equal(gate.args.some(arg => ['install', 'ci', 'publish', 'deploy', 'add', 'commit', 'push', 'sign'].includes(arg)), false);
    assert.equal(gate.args.some(arg => arg.includes('check:release-local')), false);
  }
  for (const gate of GATES.filter(gate => gate.command === 'npm')) {
    assert.deepEqual(gate.args.slice(0, 3), ['--offline', '--ignore-scripts', 'run']);
    assert.ok(gate.args[3] && !gate.args[3].startsWith('-'));
  }
  assert.deepEqual(GATES.at(-2).args, ['--no-optional-locks', 'diff', '--check']);
  assert.deepEqual(GATES.at(-1).args, ['--no-optional-locks', 'diff', '--cached', '--check']);
});

test('release-local run has no shell eval and uses fixed argv commands', () => {
  const source = readFileSync(new URL('../../scripts/check-release-local.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /shell\s*:\s*true/);
  assert.doesNotMatch(source, /\bexecSync\s*\(/);
  assert.doesNotMatch(source, /\beval\s*\(/);
});

test('unexpected lifecycle hooks are refused before any gate runs', async t => {
  assert.doesNotThrow(() => assertNoUnexpectedLifecycleScripts({ scripts: { test: 'node', build: 'node' } }));
  for (const scripts of [
    { prebuild: 'node pre.mjs' }, { posttest: 'node post.mjs' },
    { postinstall: 'node install.mjs' }, { prepublishOnly: 'node publish.mjs' },
    { precheck: 'node pre.mjs' }, { 'postcheck:package': 'node post.mjs' }
  ]) {
    assert.throws(() => assertNoUnexpectedLifecycleScripts({ scripts }), error =>
      error?.code === 'UNEXPECTED_LIFECYCLE_SCRIPT');
  }
  const fixture = mkdtempSync(join(tmpdir(), 'memory-release-lifecycle-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'fictional', scripts: { prebuild: 'node pre.mjs' } }));
  const calls = [];
  const summary = await runReleaseLocal({
    root: fixture, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async gate => { calls.push(gate.id); return pass(); }
  });
  assert.deepEqual(calls, []);
  assert.equal(summary.gates.length, 0);
  assert.equal(summary.error, 'UNEXPECTED_LIFECYCLE_SCRIPT');
  assert.equal(summary.local_checks_passed, false);
  assert.equal(summary.release_attested, false);
  assert.equal(summary.exit_code, 1);
});

test('all passing gates distinguish local checks, dirty/clean state and non-attested release', async () => {
  const calls = [];
  const states = [];
  const summary = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async ({ phase }) => { states.push(phase); return phase === 'initial' ? dirtyState() : cleanState(); },
    runGate: async gate => { calls.push(gate.id); return pass(); }
  });
  assert.deepEqual(calls, GATES.map(gate => gate.id));
  assert.deepEqual(states, ['initial', 'final']);
  assert.equal(summary.local_checks_passed, true);
  assert.equal(summary.release_attested, false);
  assert.equal(summary.release_status, 'not_attested');
  assert.equal(summary.published, false);
  assert.equal(summary.exit_code, 0);
  assert.equal(summary.error, null);
  assert.equal(summary.interrupted, false);
  assert.deepEqual(summary.versions, versions());
  assert.equal(summary.gates.length, GATES.length);
  for (const [index, gate] of summary.gates.entries()) {
    assert.equal(gate.id, GATES[index].id);
    assert.equal(gate.status, 'passed');
    assert.equal(gate.exit_code, 0);
    assert.equal(gate.signal, null);
    assert.equal(gate.error, null);
    assert.equal(typeof gate.duration_ms, 'number');
    assert.ok(gate.duration_ms >= 0);
    assert.equal('stdout' in gate || 'stderr' in gate || 'output' in gate, false);
  }
  assert.equal(summary.git.initial.state, 'dirty');
  assert.equal(summary.git.initial.dirty, true);
  assert.equal(summary.git.initial.clean, false);
  assert.equal(summary.git.final.state, 'clean');
  assert.equal(summary.git.final.dirty, false);
  assert.equal(summary.git.final.clean, true);
  const line = serializeSummary(summary);
  assert.equal(line.includes('\n'), false);
  assert.deepEqual(JSON.parse(line), summary);
});

test('a dirty final tree can pass local checks but is never a clean/attested release', async () => {
  const summary = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => dirtyState(),
    runGate: async () => pass()
  });
  assert.equal(summary.local_checks_passed, true);
  assert.equal(summary.release_attested, false);
  assert.equal(summary.release_status, 'not_attested');
  assert.equal(summary.git.initial.dirty, true);
  assert.equal(summary.git.initial.clean, false);
  assert.equal(summary.git.final.dirty, true);
  assert.equal(summary.git.final.clean, false);
  assert.equal(summary.exit_code, 0);
});

test('a failing gate exits non-zero, stops the sequence and never reports a false green', async () => {
  const calls = [];
  const summary = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async ({ phase }) => phase === 'initial' ? dirtyState() : dirtyState(),
    runGate: async gate => {
      calls.push(gate.id);
      return gate.id === 'demo' ? { exitCode: 7, signal: null, error: null } : pass();
    }
  });
  assert.deepEqual(calls, ['test', 'test_workerd', 'demo']);
  assert.equal(summary.gates.at(-1).id, 'demo');
  assert.equal(summary.gates.at(-1).status, 'failed');
  assert.equal(summary.gates.at(-1).exit_code, 7);
  assert.equal(summary.error, 'GATE_FAILED');
  assert.equal(summary.local_checks_passed, false);
  assert.equal(summary.release_attested, false);
  assert.equal(summary.exit_code, 1);
  assert.equal(summary.git.final.state, 'dirty');
});

test('spawn errors, thrown runner failures and malformed outcomes are fail-closed without leaking messages', async () => {
  const spawnError = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async () => ({ exitCode: null, signal: null, error: { code: 'ENOENT' } })
  });
  assert.equal(spawnError.gates[0].status, 'error');
  assert.equal(spawnError.gates[0].error, 'ENOENT');
  assert.equal(spawnError.gates[0].exit_code, null);
  assert.equal(spawnError.error, 'ENOENT');
  assert.equal(spawnError.exit_code, 1);
  assert.equal(spawnError.local_checks_passed, false);

  const thrown = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async () => {
      const error = new Error('hidden personal path /fictional/private/note.txt');
      error.code = 'EACCES';
      throw error;
    }
  });
  assert.equal(thrown.gates[0].status, 'error');
  assert.equal(thrown.gates[0].error, 'EACCES');
  assert.equal(serializeSummary(thrown).includes('personal'), false);
  assert.equal(serializeSummary(thrown).includes('/fictional/private'), false);
  assert.equal(thrown.exit_code, 1);

  const malformed = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async () => null
  });
  assert.equal(malformed.gates[0].status, 'error');
  assert.equal(malformed.gates[0].error, 'INVALID_GATE_OUTCOME');
  assert.equal(malformed.local_checks_passed, false);
  assert.equal(malformed.exit_code, 1);
});

test('gate signals and parent interruption are interrupted non-zero, not passed', async () => {
  const childSignal = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async () => ({ exitCode: null, signal: 'SIGTERM', error: null })
  });
  assert.equal(childSignal.gates[0].status, 'interrupted');
  assert.equal(childSignal.gates[0].signal, 'SIGTERM');
  assert.equal(childSignal.gates[0].exit_code, null);
  assert.equal(childSignal.interrupted, true);
  assert.equal(childSignal.interruption_signal, 'SIGTERM');
  assert.equal(childSignal.error, 'INTERRUPTED');
  assert.equal(childSignal.local_checks_passed, false);
  assert.equal(childSignal.exit_code, 143);

  const controller = new AbortController();
  const calls = [];
  const interrupted = await runReleaseLocal({
    root, env: {}, signal: controller.signal,
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async gate => {
      calls.push(gate.id);
      controller.abort('SIGINT');
      return pass();
    }
  });
  assert.deepEqual(calls, ['test']);
  assert.equal(interrupted.gates.length, 1);
  assert.equal(interrupted.gates[0].status, 'interrupted');
  assert.equal(interrupted.gates[0].signal, 'SIGINT');
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.error, 'INTERRUPTED');
  assert.equal(interrupted.local_checks_passed, false);
  assert.equal(interrupted.exit_code, 130);
});

test('a gate without an exit code or signal is not concluded and fails non-zero', async () => {
  const summary = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => cleanState(),
    runGate: async () => ({ exitCode: null, signal: null, error: null })
  });
  assert.equal(summary.gates[0].status, 'not_concluded');
  assert.equal(summary.gates[0].exit_code, null);
  assert.equal(summary.gates[0].signal, null);
  assert.equal(summary.error, 'GATE_NOT_CONCLUDED');
  assert.equal(summary.local_checks_passed, false);
  assert.equal(summary.exit_code, 1);
});

test('version, initial Git and final Git errors fail non-zero', async () => {
  const versionFailure = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => { throw Object.assign(new Error('x'), { code: 'VERSION_PROBE_FAILED' }); },
    collectGitState: async () => cleanState(),
    runGate: async () => pass()
  });
  assert.equal(versionFailure.error, 'VERSION_PROBE_FAILED');
  assert.equal(versionFailure.gates.length, 0);
  assert.equal(versionFailure.exit_code, 1);

  const initialGitFailure = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async () => { throw Object.assign(new Error('x'), { code: 'GIT_STATE_UNAVAILABLE' }); },
    runGate: async () => pass()
  });
  assert.equal(initialGitFailure.error, 'GIT_STATE_UNAVAILABLE');
  assert.equal(initialGitFailure.gates.length, 0);
  assert.equal(initialGitFailure.local_checks_passed, false);
  assert.equal(initialGitFailure.exit_code, 1);

  const calls = [];
  const finalGitFailure = await runReleaseLocal({
    root, env: {},
    collectVersions: async () => versions(),
    collectGitState: async ({ phase }) => {
      if (phase === 'final') throw Object.assign(new Error('x'), { code: 'GIT_STATE_UNAVAILABLE' });
      return cleanState();
    },
    runGate: async gate => { calls.push(gate.id); return pass(); }
  });
  assert.equal(calls.length, GATES.length);
  assert.equal(finalGitFailure.git.final, null);
  assert.equal(finalGitFailure.error, 'FINAL_GIT_STATE_FAILED');
  assert.equal(finalGitFailure.local_checks_passed, false);
  assert.equal(finalGitFailure.exit_code, 1);
});

test('Git status synthesis counts changes and never returns file names', () => {
  const raw = [
    ' M "fictional secret one.txt"',
    '?? fictional-secret-two.md',
    'A  staged.mjs',
    'R  new-secret.mjs',
    'old-secret.mjs',
    'UU conflict-secret.mjs',
    ''
  ].join('\0');
  const state = parsePorcelainStatus(raw);
  assert.deepEqual(state, {
    state: 'dirty', dirty: true, clean: false,
    counts: { total: 5, staged: 2, unstaged: 1, untracked: 1, conflicts: 1 }
  });
  assert.equal(serializeSummary(state).includes('secret'), false);
  assert.deepEqual(parsePorcelainStatus(''), {
    state: 'clean', dirty: false, clean: true,
    counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
  });
  assert.throws(() => parsePorcelainStatus('invalid'), error => error?.code === 'GIT_STATE_UNAVAILABLE');
});

test('gate environment is isolated from personal env and forces offline ignore-scripts npm', () => {
  const dirs = {
    home: '/fictional-isolated/home', tmp: '/fictional-isolated/tmp',
    config: '/fictional-isolated/config', cache: '/fictional-isolated/cache',
    wrangler: '/fictional-isolated/wrangler',
    userconfig: '/fictional-isolated/home/.npmrc',
    globalconfig: '/fictional-isolated/config/global-npmrc'
  };
  const env = buildGateEnv({
    baseEnv: {
      PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: '/fictional-personal/home',
      SHARED_MEMORY_KEY_PASSPHRASE: 'fictional-personal-secret',
      AWS_SECRET_ACCESS_KEY: 'fictional-personal-secret',
      NPM_TOKEN: 'fictional-personal-secret',
      npm_config_registry: 'https://external.invalid'
    },
    dirs
  });
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.HOME, dirs.home);
  assert.equal(env.TMPDIR, dirs.tmp);
  assert.equal(env.npm_config_offline, 'true');
  assert.equal(env.npm_config_ignore_scripts, 'true');
  assert.equal(env.npm_config_userconfig, dirs.userconfig);
  assert.equal(env.NPM_CONFIG_OFFLINE, 'true');
  assert.equal(env.NPM_CONFIG_IGNORE_SCRIPTS, 'true');
  assert.equal(env.WRANGLER_SEND_METRICS, 'false');
  assert.equal('SHARED_MEMORY_KEY_PASSPHRASE' in env, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in env, false);
  assert.equal('NPM_TOKEN' in env, false);
  assert.equal('npm_config_registry' in env, false);
  assert.equal(serializeSummary(env).includes('fictional-personal'), false);
  const base = baseSummary();
  assert.equal(base.release_attested, false);
  assert.equal(base.published, false);
  assert.equal(base.exit_code, 1);
});

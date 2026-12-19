#!/usr/bin/env node
/**
 * Local release-readiness verification for the source checkout.
 *
 * Runs the fixed repository gates in sequence with isolated temporary
 * HOME/npm/Wrangler paths, no shell evaluation, no publication/deployment,
 * no dependency installation and no external network configuration. Emits a
 * single machine-readable JSON summary on stdout; child output is discarded.
 * A passing local run is never a release attestation.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const NPM_GLOBAL_ARGS = Object.freeze(['--offline', '--ignore-scripts']);
const GATE_SCRIPT_NAMES = Object.freeze([
  'test', 'test:workerd', 'demo', 'demo:scenarios', 'eval', 'build', 'check', 'check:package', 'check:release-local'
]);
const INSTALL_LIFECYCLE_NAMES = new Set([
  'preinstall', 'install', 'postinstall',
  'prepublish', 'prepublishOnly', 'prepare', 'prepack', 'postpack', 'publish', 'postpublish',
  'preuninstall', 'uninstall', 'postuninstall', 'prerelease', 'postrelease'
]);

function defineGate(id, label, command, args) {
  return Object.freeze({ id, label, command, args: Object.freeze([...args]) });
}

export const GATES = Object.freeze([
  defineGate('test', 'npm test', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'test']),
  defineGate('test_workerd', 'npm run test:workerd', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'test:workerd']),
  defineGate('demo', 'npm run demo', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'demo']),
  defineGate('demo_scenarios', 'npm run demo:scenarios', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'demo:scenarios']),
  defineGate('eval_check', 'npm run eval -- --check', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'eval', '--', '--check']),
  defineGate('build', 'npm run build', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'build']),
  defineGate('check', 'npm run check', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'check']),
  defineGate('check_package', 'npm run check:package', 'npm', [...NPM_GLOBAL_ARGS, 'run', 'check:package']),
  defineGate('git_diff_check', 'git diff --check', 'git', ['--no-optional-locks', 'diff', '--check']),
  defineGate('git_diff_cached_check', 'git diff --cached --check', 'git', ['--no-optional-locks', 'diff', '--cached', '--check'])
]);

export function safeErrorCode(error, fallback = 'UNEXPECTED_ERROR') {
  const raw = typeof error === 'string' ? error : error?.code;
  return typeof raw === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(raw) ? raw : fallback;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/** Refuse manifest hooks that npm could run around the fixed gates or during install/publish. */
export function assertNoUnexpectedLifecycleScripts(manifest) {
  const scripts = manifest?.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) {
    throw codedError('PACKAGE_MANIFEST_INVALID');
  }
  for (const name of Object.keys(scripts)) {
    if (INSTALL_LIFECYCLE_NAMES.has(name)) throw codedError('UNEXPECTED_LIFECYCLE_SCRIPT');
    for (const gate of GATE_SCRIPT_NAMES) {
      if (name === `pre${gate}` || name === `post${gate}`) throw codedError('UNEXPECTED_LIFECYCLE_SCRIPT');
    }
  }
}

export function buildGateEnv({ baseEnv = process.env, dirs }) {
  const env = {
    PATH: baseEnv.PATH ?? baseEnv.Path ?? '',
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    TMPDIR: dirs.tmp,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    XDG_CONFIG_HOME: dirs.config,
    XDG_CACHE_HOME: dirs.cache,
    SHARED_MEMORY_HOME: dirs.home,
    npm_config_offline: 'true',
    npm_config_ignore_scripts: 'true',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_cache: dirs.cache,
    npm_config_userconfig: dirs.userconfig,
    npm_config_globalconfig: dirs.globalconfig,
    NPM_CONFIG_OFFLINE: 'true',
    NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NO_UPDATE_NOTIFIER: '1',
    WRANGLER_CACHE_DIR: dirs.wrangler,
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    GIT_OPTIONAL_LOCKS: '0'
  };
  if (baseEnv.LANG) env.LANG = baseEnv.LANG;
  else if (baseEnv.LC_ALL) env.LANG = baseEnv.LC_ALL;
  else env.LANG = 'en_US.UTF-8';
  for (const key of ['LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM']) {
    if (baseEnv[key]) env[key] = baseEnv[key];
  }
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (baseEnv[key]) env[key] = baseEnv[key];
  }
  return env;
}

function probeVersion(command, args, env) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, env
  });
  if (result.error || result.status !== 0) return null;
  const first = String(result.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
  return first || null;
}

export function defaultCollectVersions({ root, env, manifest }) {
  void root;
  const npmVersion = probeVersion('npm', ['--version'], env);
  const gitOutput = probeVersion('git', ['--version'], env);
  const gitMatch = /^git version\s+(\S+)/.exec(gitOutput ?? '');
  if (!npmVersion || !gitMatch) throw codedError('VERSION_PROBE_FAILED');
  return {
    node: process.version,
    npm: npmVersion,
    git: gitMatch[1],
    package: typeof manifest?.version === 'string' ? manifest.version : null,
    wrangler: manifest?.devDependencies?.wrangler ?? manifest?.dependencies?.wrangler ?? null
  };
}

const UNMERGED_STATUSES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/** Convert porcelain v1 -z output into counts only; file names are never returned. */
export function parsePorcelainStatus(output) {
  if (typeof output !== 'string') throw codedError('GIT_STATE_UNAVAILABLE');
  const records = output.split('\0');
  let entries = 0, staged = 0, unstaged = 0, untracked = 0, conflicts = 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    if (record.length < 3 || record[2] !== ' ') throw codedError('GIT_STATE_UNAVAILABLE');
    const x = record[0], y = record[1];
    const xy = x + y;
    entries++;
    if (xy === '??') {
      untracked++;
      continue;
    }
    if (xy === '!!') continue;
    if (UNMERGED_STATUSES.has(xy)) {
      conflicts++;
    } else {
      if (x !== ' ') staged++;
      if (y !== ' ') unstaged++;
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') index++;
  }
  const dirty = entries > 0;
  return {
    state: dirty ? 'dirty' : 'clean',
    dirty,
    clean: !dirty,
    counts: { total: entries, staged, unstaged, untracked, conflicts }
  };
}

function runGit(args, root, env) {
  const result = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
    env: { ...env, LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C', GIT_OPTIONAL_LOCKS: '0' }
  });
  if (result.error || result.status !== 0) throw codedError('GIT_STATE_UNAVAILABLE');
  return String(result.stdout ?? '');
}

export function defaultCollectGitState({ root, env }) {
  const head = runGit(['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'], root, env).trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) throw codedError('GIT_STATE_UNAVAILABLE');
  const status = runGit(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], root, env);
  return { head, ...parsePorcelainStatus(status) };
}

function normalizeSignal(value, fallback = 'SIGTERM') {
  return typeof value === 'string' && /^SIG[A-Z0-9]+$/.test(value) ? value : fallback;
}

function signalExitCode(signal) {
  if (signal === 'SIGHUP') return 129;
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 1;
}

/** Spawn one fixed gate without a shell; stdout/stderr are discarded. */
export function spawnGate(gate, { root, env, signal } = {}) {
  return new Promise(resolveResult => {
    if (signal?.aborted) {
      resolveResult({ exitCode: null, signal: normalizeSignal(signal.reason), error: null });
      return;
    }
    let settled = false, child = null, killTimer = null;
    const onAbort = () => {
      if (!child) return;
      try { child.kill(normalizeSignal(signal.reason)); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 5000);
      killTimer.unref?.();
    };
    const finish = outcome => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolveResult(outcome);
    };
    try {
      child = spawn(gate.command, gate.args, {
        cwd: root, env, shell: false, windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore']
      });
    } catch (error) {
      finish({ exitCode: null, signal: null, error: { code: safeErrorCode(error, 'SPAWN_ERROR') } });
      return;
    }
    child.once('error', error => finish({
      exitCode: null, signal: null, error: { code: safeErrorCode(error, 'SPAWN_ERROR') }
    }));
    child.once('close', (code, termSignal) => finish({
      exitCode: termSignal ? null : code,
      signal: termSignal ?? null,
      error: null
    }));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function normalizeOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    return { status: 'error', exit_code: null, signal: null, error_code: 'INVALID_GATE_OUTCOME' };
  }
  if (outcome.error !== undefined && outcome.error !== null) {
    const code = safeErrorCode(outcome.error, safeErrorCode(outcome.code, 'GATE_ERROR'));
    return { status: 'error', exit_code: null, signal: null, error_code: code };
  }
  if (outcome.signal) {
    return { status: 'interrupted', exit_code: null, signal: normalizeSignal(outcome.signal), error_code: null };
  }
  if (Number.isInteger(outcome.exitCode)) {
    if (outcome.exitCode === 0) return { status: 'passed', exit_code: 0, signal: null, error_code: null };
    return { status: 'failed', exit_code: outcome.exitCode, signal: null, error_code: null };
  }
  return { status: 'not_concluded', exit_code: null, signal: null, error_code: null };
}

export function baseSummary() {
  return {
    schema: 'shared-memory-release-local/1',
    command: 'npm run check:release-local',
    mode: 'local_verification_only',
    local_checks_passed: false,
    release_attested: false,
    release_status: 'not_attested',
    published: false,
    versions: null,
    git: { initial: null, final: null },
    gates: [],
    duration_ms: 0,
    interrupted: false,
    interruption_signal: null,
    error: null,
    exit_code: 1
  };
}

export function serializeSummary(summary) {
  return JSON.stringify(summary);
}

export async function runReleaseLocal({
  root = fileURLToPath(new URL('../', import.meta.url)),
  env = process.env,
  signal = undefined,
  runGate = spawnGate,
  collectVersions = defaultCollectVersions,
  collectGitState = defaultCollectGitState,
  clock = () => performance.now()
} = {}) {
  const summary = baseSummary();
  const started = clock();
  const interruptedSignal = () => signal?.aborted ? normalizeSignal(signal.reason) : null;

  try {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    } catch {
      throw codedError('PACKAGE_MANIFEST_INVALID');
    }
    assertNoUnexpectedLifecycleScripts(manifest);
    summary.versions = await collectVersions({ root, env, manifest });
    summary.git.initial = await collectGitState({ root, env, phase: 'initial' });

    if (signal?.aborted) {
      summary.interrupted = true;
      summary.interruption_signal = interruptedSignal();
      summary.error = 'INTERRUPTED';
    } else {
      for (const gate of GATES) {
        if (signal?.aborted) {
          summary.interrupted = true;
          summary.interruption_signal = interruptedSignal();
          summary.error = 'INTERRUPTED';
          break;
        }
        const gateStarted = clock();
        let outcome;
        try {
          outcome = await runGate(gate, { root, env, signal });
        } catch (error) {
          outcome = { exitCode: null, signal: null, error: { code: safeErrorCode(error, 'GATE_RUNNER_THREW') } };
        }
        let normalized = normalizeOutcome(outcome);
        if (signal?.aborted) {
          normalized = {
            status: 'interrupted', exit_code: null,
            signal: interruptedSignal(), error_code: null
          };
        }
        const duration = Math.max(0, Math.round(clock() - gateStarted));
        summary.gates.push({
          id: gate.id,
          name: gate.label,
          command: [gate.command, ...gate.args],
          status: normalized.status,
          exit_code: normalized.exit_code,
          signal: normalized.signal,
          error: normalized.error_code,
          duration_ms: duration
        });
        if (normalized.status !== 'passed') {
          if (normalized.status === 'interrupted') {
            summary.interrupted = true;
            summary.interruption_signal = summary.interruption_signal ?? normalized.signal;
            summary.error = 'INTERRUPTED';
          } else if (normalized.status === 'failed') {
            summary.error = 'GATE_FAILED';
          } else if (normalized.status === 'not_concluded') {
            summary.error = 'GATE_NOT_CONCLUDED';
          } else {
            summary.error = normalized.error_code ?? 'GATE_ERROR';
          }
          break;
        }
      }
    }
  } catch (error) {
    if (!summary.error) summary.error = safeErrorCode(error, 'UNEXPECTED_ERROR');
  }

  if (summary.git.initial) {
    try {
      summary.git.final = await collectGitState({ root, env, phase: 'final' });
    } catch {
      summary.git.final = null;
      if (!summary.error) summary.error = 'FINAL_GIT_STATE_FAILED';
    }
  }

  if (signal?.aborted) {
    summary.interrupted = true;
    summary.interruption_signal = summary.interruption_signal ?? interruptedSignal();
    if (!summary.error) summary.error = 'INTERRUPTED';
  }
  summary.duration_ms = Math.max(0, Math.round(clock() - started));
  const allGatesPassed = summary.gates.length === GATES.length &&
    summary.gates.every(gate => gate.status === 'passed');
  summary.local_checks_passed = !summary.error && !summary.interrupted &&
    summary.git.initial !== null && summary.git.final !== null && allGatesPassed;
  summary.release_attested = false;
  summary.release_status = 'not_attested';
  summary.published = false;
  if (summary.local_checks_passed) summary.exit_code = 0;
  else if (summary.interruption_signal) summary.exit_code = signalExitCode(summary.interruption_signal);
  else summary.exit_code = 1;
  return summary;
}

async function createIsolatedDirs() {
  const root = await mkdtemp(join(tmpdir(), 'memory-release-local-'));
  const dirs = {
    root,
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    config: join(root, 'config'),
    cache: join(root, 'cache'),
    wrangler: join(root, 'wrangler-cache'),
    userconfig: join(root, 'home', '.npmrc'),
    globalconfig: join(root, 'config', 'global-npmrc')
  };
  for (const dir of [dirs.home, dirs.tmp, dirs.config, dirs.cache, dirs.wrangler]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(dirs.userconfig, '', { mode: 0o600 });
  await writeFile(dirs.globalconfig, '', { mode: 0o600 });
  return dirs;
}

async function main() {
  const controller = new AbortController();
  let signalName = null;
  const onSignal = name => {
    if (signalName) process.exit(signalExitCode(name));
    signalName = name;
    controller.abort(name);
  };
  const listeners = new Map([
    ['SIGINT', () => onSignal('SIGINT')],
    ['SIGTERM', () => onSignal('SIGTERM')],
    ['SIGHUP', () => onSignal('SIGHUP')]
  ]);
  for (const [name, listener] of listeners) process.on(name, listener);

  let dirs = null;
  let summary = baseSummary();
  try {
    dirs = await createIsolatedDirs();
    const env = buildGateEnv({ baseEnv: process.env, dirs });
    summary = await runReleaseLocal({
      root: fileURLToPath(new URL('../', import.meta.url)),
      env, signal: controller.signal
    });
    if (signalName) {
      summary.interrupted = true;
      summary.interruption_signal = signalName;
      summary.error = 'INTERRUPTED';
      summary.local_checks_passed = false;
      summary.release_attested = false;
      summary.release_status = 'not_attested';
      summary.published = false;
      summary.exit_code = signalExitCode(signalName);
    }
  } catch (error) {
    summary = baseSummary();
    summary.error = safeErrorCode(error, 'INTERNAL_ERROR');
    if (signalName) {
      summary.interrupted = true;
      summary.interruption_signal = signalName;
      summary.error = 'INTERRUPTED';
      summary.exit_code = signalExitCode(signalName);
    }
  } finally {
    for (const [name, listener] of listeners) process.off(name, listener);
    if (dirs) await rm(dirs.root, { recursive: true, force: true }).catch(() => {});
  }
  process.stdout.write(serializeSummary(summary) + '\n');
  process.exitCode = summary.exit_code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

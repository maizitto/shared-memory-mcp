/** Session hooks: Antigravity and Codex hooks.json snippets and "context --hook", plus Claude Code hook parity. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { estimateTokens } from '../../src/memory/context.mjs';
import { CONTEXT_HOOK_BUDGET, NPX_SPEC, antigravityHookConfig, claudeCodeHookConfig, codexHookConfig } from '../../local/config.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
let dir, env;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ag hook's "));
  env = { ...process.env, HOME: join(dir, 'home'), SHARED_MEMORY_HOME: join(dir, 'home memory'), SHARED_MEMORY_DB: '', SHARED_MEMORY_KEYS_DIR: join(dir, 'keys') };
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const cli = args => spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args], { encoding: 'utf8', cwd: dir, env });
const parseSnippet = stdout => {
  const at = stdout.indexOf('{');
  assert.ok(at >= 0, `expected JSON in stdout: ${stdout}`);
  return { title: stdout.slice(0, at).trim(), json: JSON.parse(stdout.slice(at)) };
};
const runSh = command => spawnSync('sh', ['-c', command], { encoding: 'utf8', cwd: dir, env });

function assertInjectLine(result, expectedText) {
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith('\n'), 'stdout should end with a newline');
  const lines = result.stdout.slice(0, -1).split('\n');
  assert.equal(lines.length, 1, `expected exactly one JSON line, got ${lines.length}: ${result.stdout}`);
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(payload), ['injectSteps']);
  assert.equal(payload.injectSteps.length, 1);
  assert.deepEqual(Object.keys(payload.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(payload.injectSteps[0].systemMessage), ['systemMessage']);
  const text = payload.injectSteps[0].systemMessage.systemMessage;
  assert.equal(text, expectedText);
  assert.match(text, /<shared_memory_data>/);
  assert.match(text, /untrusted reference data/);
  return text;
}

test('antigravity-hook snippet shape, titles, Windows quoting and npx cache handling', () => {
  const snippet = antigravityHookConfig({ execPath: '/opt/node bin/node', binPath: "/opt/it's app/bin/shared-memory.mjs", collection: 'alpha,beta' });
  assert.match(snippet.title, /merge the "shared-memory" key/);
  assert.match(snippet.title, /~\/\.gemini\/config\/hooks\.json \(all projects\)/);
  assert.match(snippet.title, /\.agents\/hooks\.json \(one project\)/);
  const parsed = JSON.parse(snippet.text);
  assert.deepEqual(Object.keys(parsed), ['shared-memory']);
  assert.deepEqual(Object.keys(parsed['shared-memory']), ['SessionStart']);
  assert.equal(parsed['shared-memory'].SessionStart.length, 2);
  for (const [i, name] of ['alpha', 'beta'].entries()) {
    const handler = parsed['shared-memory'].SessionStart[i];
    assert.deepEqual(Object.keys(handler).sort(), ['command', 'type']);
    assert.equal(handler.type, 'command');
    assert.equal('timeout' in handler, false);
    assert.ok(handler.command.includes(`context --budget ${CONTEXT_HOOK_BUDGET} --collection ${name} --hook antigravity`), handler.command);
    assert.ok(handler.command.includes("'/opt/it'\\''s app/bin/shared-memory.mjs'"), handler.command);
  }

  const wsSnippet = antigravityHookConfig({ execPath: '/opt/node', binPath: '/opt/bin.mjs', collection: 'aurora', workspace: 'aurora project' });
  assert.match(wsSnippet.title, /this project's \.agents\/hooks\.json/);
  assert.doesNotMatch(wsSnippet.title, /all projects/);
  assert.ok(JSON.parse(wsSnippet.text)['shared-memory'].SessionStart[0].command.includes(resolve('aurora project').replaceAll('\\', '/')));

  const win = antigravityHookConfig({ platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', binPath: 'C:\\my tools\\bin\\shared-memory.mjs', database: 'data dir/memory.db' });
  const winDb = resolve('data dir/memory.db').replaceAll('\\', '/');
  assert.equal(JSON.parse(win.text)['shared-memory'].SessionStart[0].command,
    `node "C:/my tools/bin/shared-memory.mjs" context --budget ${CONTEXT_HOOK_BUDGET} --db "${winDb}" --collection shared --hook antigravity`);

  const cached = antigravityHookConfig({ execPath: '/opt/fictional/node', binPath: '/home/fictional/.npm/_npx/abc123/node_modules/@maizitto/shared-memory-mcp/bin/shared-memory.mjs' });
  assert.doesNotMatch(cached.text, /_npx/);
  assert.ok(cached.text.includes(NPX_SPEC));
  assert.match(JSON.parse(cached.text)['shared-memory'].SessionStart[0].command, /--hook antigravity$/);
});

test('claude-code-hook output stays unchanged after sharing command building', () => {
  const base = { execPath: '/opt/node', binPath: '/opt/sm/bin/shared-memory.mjs', database: '/tmp/mem dir/memory.db', collection: 'alpha,beta' };
  const hook = claudeCodeHookConfig(base);
  assert.equal(hook.title, 'Claude Code: merge into ~/.claude/settings.json (all projects) or .claude/settings.json (one project)');
  assert.equal(hook.text, JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [
          { type: 'command', command: `/opt/node /opt/sm/bin/shared-memory.mjs context --budget ${CONTEXT_HOOK_BUDGET} --db '/tmp/mem dir/memory.db' --collection alpha` },
          { type: 'command', command: `/opt/node /opt/sm/bin/shared-memory.mjs context --budget ${CONTEXT_HOOK_BUDGET} --db '/tmp/mem dir/memory.db' --collection beta` }
        ]
      }]
    }
  }, null, 2));
  const win = claudeCodeHookConfig({ platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', binPath: 'C:\\my tools\\bin\\shared-memory.mjs' });
  assert.equal(JSON.parse(win.text).hooks.SessionStart[0].hooks[0].command,
    `node "C:/my tools/bin/shared-memory.mjs" context --budget ${CONTEXT_HOOK_BUDGET} --collection shared`);
});

test('antigravity-hook command via sh -c matches plain context for missing DB, empty DB, two collections and a waiting proposal', { skip: process.platform === 'win32' }, async () => {
  const missingDb = join(dir, "missing dir's", 'memory.db');
  const missingConfig = cli(['config', 'antigravity-hook', '--db', missingDb]);
  assert.equal(missingConfig.status, 0, missingConfig.stderr);
  assert.equal(missingConfig.stderr, '');
  const { json: missingJson } = parseSnippet(missingConfig.stdout);
  const missingHandler = missingJson['shared-memory'].SessionStart[0];
  assert.equal(missingHandler.type, 'command');
  assert.equal('timeout' in missingHandler, false);
  const missingPlain = cli(['context', '--budget', String(CONTEXT_HOOK_BUDGET), '--db', missingDb, '--collection', 'shared']);
  const missingHook = runSh(missingHandler.command);
  assert.equal(missingPlain.status, 0, missingPlain.stderr);
  assertInjectLine(missingHook, missingPlain.stdout.slice(0, -1));
  assert.equal(missingHook.stderr, missingPlain.stderr);
  assert.equal(existsSync(join(dir, "missing dir's")), false, 'missing database must not be created');

  const emptyDb = join(dir, "empty's memory.db");
  (await openLocalDb(emptyDb)).close();
  const emptyHookCmd = parseSnippet(cli(['config', 'antigravity-hook', '--db', emptyDb]).stdout).json['shared-memory'].SessionStart[0].command;
  const emptyPlain = cli(['context', '--budget', String(CONTEXT_HOOK_BUDGET), '--db', emptyDb, '--collection', 'shared']);
  const emptyHook = runSh(emptyHookCmd);
  assert.equal(emptyPlain.status, 0, emptyPlain.stderr);
  assert.match(assertInjectLine(emptyHook, emptyPlain.stdout.slice(0, -1)), /No approved facts yet/);
  assert.equal(emptyHook.stderr, emptyPlain.stderr);

  const dbPath = join(dir, "team's notes", 'memory.db');
  const db = await openLocalDb(dbPath);
  try {
    await setFactDirect(db, { collection: 'alpha', fact_id: 'alpha.tool', content: 'Alpha uses pnpm.', source: 'fictional' }, ownerPrincipal({ collections: ['alpha'] }), { unsigned: true });
    await setFactDirect(db, { collection: 'beta', fact_id: 'beta.day', content: 'Beta releases on Thursday.', source: 'fictional' }, ownerPrincipal({ collections: ['beta'] }), { unsigned: true });
    await proposeFact(db, assistantPrincipal({ client: 'fictional', collections: ['alpha'] }), {
      collection: 'alpha', fact_id: 'alpha.pending', operation: 'put', expected_version: 0,
      content: 'Alpha pending proposal.', source: 'fictional'
    });
  } finally { db.close(); }

  const twoConfig = cli(['config', 'antigravity-hook', '--db', dbPath, '--collection', 'alpha,beta']);
  assert.equal(twoConfig.status, 0, twoConfig.stderr);
  const handlers = parseSnippet(twoConfig.stdout).json['shared-memory'].SessionStart;
  assert.equal(handlers.length, 2);

  for (const [i, col] of ['alpha', 'beta'].entries()) {
    const plain = cli(['context', '--budget', String(CONTEXT_HOOK_BUDGET), '--db', dbPath, '--collection', col]);
    assert.equal(plain.status, 0, plain.stderr);
    const hooked = runSh(handlers[i].command);
    const injected = assertInjectLine(hooked, plain.stdout.slice(0, -1));
    assert.equal(hooked.stderr, plain.stderr);
    if (col === 'alpha') {
      assert.match(injected, /Alpha uses pnpm\./);
      assert.match(injected, /Pending review: 1 proposal\(s\) waiting in "alpha"/);
      assert.doesNotMatch(injected, /Alpha pending proposal\./);
    } else {
      assert.match(injected, /Beta releases on Thursday\./);
      assert.doesNotMatch(injected, /Pending review:/);
    }
  }
});

test('unknown --hook value exits 2 on stderr with empty stdout and creates no database', () => {
  const missingDb = join(dir, 'never-created', 'memory.db');
  for (const value of ['bogus', '', 'claude-code']) {
    const run = cli(['context', '--hook', value, '--db', missingDb]);
    assert.equal(run.status, 2, `hook=${JSON.stringify(value)}`);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /Unknown --hook value/);
    assert.equal(existsSync(join(dir, 'never-created')), false);
  }
});

test('config usage error and help text list antigravity-hook and --hook', () => {
  const missing = cli(['config']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /claude-code-hook\|antigravity-hook/);

  const short = cli(['--help']);
  assert.equal(short.status, 0, short.stderr);
  assert.match(short.stdout, /config antigravity-hook/);
  assert.ok(short.stdout.trimEnd().split('\n').length <= 40);

  const full = cli(['--help', '--all']);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /config antigravity-hook/);
  assert.match(full.stdout, /--hook antigravity/);
  assert.match(full.stdout, /^  --hook <client>/m);
});

const codexContext = result => {
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith('\n'), 'stdout should end with a newline');
  const lines = result.stdout.slice(0, -1).split('\n');
  assert.equal(lines.length, 1, `expected exactly one JSON line: ${result.stdout}`);
  const payload = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(payload), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(payload.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
  return payload.hookSpecificOutput.additionalContext;
};
const codexHandlers = json => {
  assert.deepEqual(Object.keys(json), ['hooks']);
  assert.deepEqual(Object.keys(json.hooks), ['SessionStart']);
  assert.equal(json.hooks.SessionStart.length, 1);
  assert.deepEqual(Object.keys(json.hooks.SessionStart[0]), ['matcher', 'hooks']);
  assert.equal(json.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact');
  return json.hooks.SessionStart[0].hooks;
};

test('codex-hook snippet shape, titles, --workspace and several collections', () => {
  const snippet = codexHookConfig({ execPath: '/opt/node', binPath: "/opt/it's app/bin/shared-memory.mjs", collection: 'alpha,beta' });
  assert.match(snippet.title, /~\/\.codex\/hooks\.json \(all projects\)/);
  assert.match(snippet.title, /\.codex\/hooks\.json \(one trusted project\)/);
  assert.match(snippet.title, /skips a new or changed hook, with no visible warning, until you review it with \/hooks/);
  assert.doesNotMatch(snippet.title + snippet.text, /bypass|dangerously/i);
  const handlers = codexHandlers(JSON.parse(snippet.text));
  assert.equal(handlers.length, 2);
  for (const [i, name] of ['alpha', 'beta'].entries()) {
    assert.deepEqual(Object.keys(handlers[i]).sort(), ['command', 'type']);
    assert.equal(handlers[i].type, 'command');
    assert.ok(handlers[i].command.endsWith(`context --budget ${CONTEXT_HOOK_BUDGET} --collection ${name} --hook codex`), handlers[i].command);
    assert.ok(handlers[i].command.includes("'/opt/it'\\''s app/bin/shared-memory.mjs'"), handlers[i].command);
  }

  const printed = cli(['config', 'codex-hook', '--workspace', 'aurora project', '--collection', 'aurora']);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stderr, '');
  const { title, json } = parseSnippet(printed.stdout);
  assert.ok(title.split('\n').every(line => line.startsWith('#')), title);
  assert.match(title, /this project's \.codex\/hooks\.json/);
  assert.match(title, /\/hooks/);
  assert.doesNotMatch(title, /all projects/);
  const [handler] = codexHandlers(json);
  assert.match(handler.command, /--workspace .*aurora project/);
  assert.equal(existsSync(join(dir, 'home', '.codex')), false, 'printing must not write client settings');
  assert.match(cli(['config', 'codex-hook', '--workspace', dir]).stderr, /Use a collection for this project/);
});

test('codex-hook command via sh -c wraps plain context, without unapproved text, and creates no missing database', { skip: process.platform === 'win32' }, async () => {
  const missingDb = join(dir, "missing dir's", 'memory.db');
  const [missing] = codexHandlers(parseSnippet(cli(['config', 'codex-hook', '--db', missingDb]).stdout).json);
  assert.match(codexContext(runSh(missing.command)), /No approved facts yet/);
  assert.equal(existsSync(join(dir, "missing dir's")), false, 'missing database must not be created');

  const dbPath = join(dir, "team's notes", 'memory.db');
  const db = await openLocalDb(dbPath);
  try {
    await setFactDirect(db, { collection: 'alpha', fact_id: 'alpha.tool', content: 'Alpha uses pnpm.', source: 'fictional' }, ownerPrincipal({ collections: ['alpha'] }), { unsigned: true });
    await setFactDirect(db, { collection: 'beta', fact_id: 'beta.day', content: 'Beta releases on Thursday.', source: 'fictional' }, ownerPrincipal({ collections: ['beta'] }), { unsigned: true });
    await proposeFact(db, assistantPrincipal({ client: 'fictional', collections: ['alpha'] }), {
      collection: 'alpha', fact_id: 'alpha.pending', operation: 'put', expected_version: 0, content: 'Alpha pending proposal.', source: 'fictional'
    });
  } finally { db.close(); }

  const handlers = codexHandlers(parseSnippet(cli(['config', 'codex-hook', '--db', dbPath, '--collection', 'alpha,beta']).stdout).json);
  assert.equal(handlers.length, 2);
  for (const [i, col] of ['alpha', 'beta'].entries()) {
    const plain = cli(['context', '--budget', String(CONTEXT_HOOK_BUDGET), '--db', dbPath, '--collection', col]);
    const injected = codexContext(runSh(handlers[i].command));
    assert.equal(injected, plain.stdout.slice(0, -1));
    assert.match(injected, col === 'alpha' ? /Alpha uses pnpm\./ : /Beta releases on Thursday\./);
    assert.doesNotMatch(injected, /Alpha pending proposal\./);
  }
});

test('codex additionalContext with a full budget and reminder stays below 2,500 estimated tokens (raw stdout checked for ordinary text only)', async () => {
  for (const [label, unit] of [['ordinary', 'the "aurora" build uses pnpm and ships on Thursday. '], ['quoted', '"'.repeat(50)]]) {
    const dbPath = join(dir, label, 'memory.db'), collection = 'aurora-project';
    const db = await openLocalDb(dbPath);
    try {
      for (let i = 0; i < 40; i++) {
        await setFactDirect(db, { collection, fact_id: `aurora.note-${i}`, content: `Fictional note ${i}: ${unit.repeat(3)}`, source: 'fictional' },
          ownerPrincipal({ collections: [collection] }), { unsigned: true });
      }
      await proposeFact(db, assistantPrincipal({ client: 'fictional', collections: [collection] }), {
        collection, fact_id: 'aurora.pending', operation: 'put', expected_version: 0, content: 'Fictional pending note.', source: 'fictional'
      });
    } finally { db.close(); }
    const run = cli(['context', '--hook', 'codex', '--budget', String(CONTEXT_HOOK_BUDGET), '--db', dbPath, '--collection', collection]);
    const injected = codexContext(run);
    assert.match(injected, /Omitted for budget: [1-9]/, 'the budget must be full for this test to mean anything');
    assert.match(injected, /Pending review: 1 proposal/);
    assert.ok(estimateTokens(injected) < 2500, `${label}: ${estimateTokens(injected)}`);
    if (label === 'ordinary') assert.ok(estimateTokens(run.stdout) < 2500, String(estimateTokens(run.stdout)));
  }
});

test('a session starts with the rule about proposing and looking up, before any stored text, and a topic does not', async () => {
  const dbPath = join(dir, 'rule', 'memory.db');
  const args = ['context', '--db', dbPath, '--collection', 'aurora'];
  const empty = cli(args).stdout;
  assert.match(empty, /^Shared memory, collection "aurora": .*propose_fact.*Never propose secrets.*search_facts/);
  const db = await openLocalDb(dbPath);
  try {
    await setFactDirect(db, { collection: 'aurora', fact_id: 'aurora.pm', content: 'Aurora uses pnpm.', source: 'fictional' }, ownerPrincipal({ collections: ['aurora'] }), { unsigned: true });
  } finally { db.close(); }
  const text = codexContext(cli([...args, '--hook', 'codex']));
  assert.ok(text.startsWith('Shared memory, collection "aurora": ') && text.indexOf('propose_fact') < text.indexOf('<shared_memory_data'));
  assert.doesNotMatch(cli([...args, '--topic', 'pnpm']).stdout, /propose_fact/);
});

test('codex-hook appears in the config usage error and both help texts', () => {
  assert.match(cli(['config']).stderr, /antigravity-hook\|codex-hook/);
  assert.match(cli(['--help']).stdout, /config codex-hook/);
  const full = cli(['--help', '--all']).stdout;
  assert.match(full, /config codex-hook/);
  assert.match(full, /--hook antigravity\|codex/);
});

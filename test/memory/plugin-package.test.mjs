/** The installable plugin folder and the MCPB manifest: generated, complete, and without an approval path. Fictional data only. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, unlink, appendFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_PATH, ROOT, checkPlugin, listFiles, writePlugin } from '../../scripts/build-plugin.mjs';
import { mcpbManifest } from '../../scripts/build-mcpb.mjs';
import { LICENSE_FILES, RUNTIME_FILES } from '../../scripts/build-macos-app.mjs';
import { AGENT_INSTRUCTIONS } from '../../local/instructions.mjs';
import { CONTEXT_HOOK_BUDGET } from '../../local/config.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { TOOLS } from '../../src/memory/mcp.mjs';

const PLUGIN = join(ROOT, PLUGIN_PATH);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const pkg = await readJson(join(ROOT, 'package.json'));
const inPlugin = path => readJson(join(PLUGIN, path));
let dir, copy, home, env;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'plugin package '));
  copy = join(dir, 'installed plugin');
  home = join(dir, 'home');
  await cp(PLUGIN, copy, { recursive: true });
  env = { ...process.env, HOME: home, USERPROFILE: home, SHARED_MEMORY_HOME: join(home, 'memory') };
  delete env.SHARED_MEMORY_DB;
  delete env.SHARED_MEMORY_KEYS_DIR;
  const db = await openLocalDb(join(env.SHARED_MEMORY_HOME, 'memory.db'));
  try {
    await setFactDirect(db, { collection: 'shared', fact_id: 'aurora.tool', content: 'The fictional Aurora project uses pnpm.', source: 'fictional' },
      ownerPrincipal({ collections: ['shared'] }), { unsigned: true });
  } finally { db.close(); }
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

test('the committed plugin folder is up to date', () => {
  const { missing, different, extra } = checkPlugin();
  assert.deepEqual({ missing, different, extra }, { missing: [], different: [], extra: [] });
  for (const path of [...RUNTIME_FILES.map(file => `server/${file}`), ...LICENSE_FILES]) assert.ok(existsSync(join(PLUGIN, path)), path);
});

test('check names a changed, a missing and an extra file; write repairs them', async () => {
  const broken = join(dir, 'broken copy');
  await cp(PLUGIN, broken, { recursive: true });
  await appendFile(join(broken, 'server/local/config.mjs'), '// drift\n');
  await unlink(join(broken, 'README.md'));
  await writeFile(join(broken, '.mcp.json'), '{}\n');
  await writeFile(join(broken, '.DS_Store'), 'ignored');
  const result = checkPlugin({ dir: broken });
  assert.equal(result.ok, false);
  assert.deepEqual(result.different, ['server/local/config.mjs']);
  assert.deepEqual(result.missing, ['README.md']);
  assert.deepEqual(result.extra, ['.mcp.json']);
  writePlugin({ dir: broken });
  assert.equal(checkPlugin({ dir: broken }).ok, true);
});

test('manifests carry the package version and no file a client would pick up by accident', async () => {
  for (const path of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.antigravity-plugin/plugin.json']) {
    const manifest = await inPlugin(path);
    assert.equal(manifest.name, 'shared-memory', path);
    assert.equal(manifest.version, pkg.version, path);
  }
  assert.equal(mcpbManifest().version, pkg.version);
  const paths = listFiles(PLUGIN).map(file => file.path);
  for (const forbidden of ['.mcp.json', 'plugin.json', 'package.json', 'package-lock.json', 'hooks/hooks.json']) assert.ok(!paths.includes(forbidden), forbidden);
  assert.ok(!paths.some(path => path.startsWith('bin/') || path.startsWith('commands/')));
});

test('every path a manifest or marketplace names exists', async () => {
  const claude = await inPlugin('.claude-plugin/plugin.json');
  const codex = await inPlugin('.codex-plugin/plugin.json');
  for (const path of [claude.hooks, codex.skills, codex.mcpServers, codex.hooks]) assert.ok(existsSync(join(PLUGIN, path)), path);
  const servers = [claude, await inPlugin('codex.mcp.json'), await inPlugin('mcp_config.json')].map(file => file.mcpServers['shared-memory']);
  for (const { command, args } of servers) {
    assert.equal(command, 'node');
    assert.ok(statSync(join(PLUGIN, args[0].replace(/^\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/, '.'))).isFile(), args[0]);
  }
  assert.deepEqual(servers.map(server => server.args.at(-1)), ['claude-code', 'codex', 'antigravity']);
  // Codex leaves ${PLUGIN_ROOT} in MCP arguments as it is.
  assert.equal(servers[1].cwd, '.');
  assert.doesNotMatch(JSON.stringify(servers[1]), /\$\{/);
  for (const market of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
    const { name, plugins } = await readJson(join(ROOT, market));
    assert.equal(name, 'maizitto');
    assert.equal(plugins.length, 1);
    assert.ok(existsSync(join(ROOT, plugins[0].source.path ?? plugins[0].source)), market);
  }
});

test('the skill says what AGENT_INSTRUCTIONS says and pre-allows only reads and proposals', async () => {
  const text = await readFile(join(PLUGIN, 'skills/shared-memory/SKILL.md'), 'utf8');
  const [, front, body] = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
  assert.equal(body, AGENT_INSTRUCTIONS);
  assert.match(front, /^name: shared-memory$/m);
  assert.match(front, /^description: "Before advising .+"$/m);
  const allowed = /^allowed-tools: (.+)$/m.exec(front)[1].split(', ');
  const prefix = 'mcp__plugin_shared-memory_shared-memory__';
  assert.ok(allowed.every(tool => tool.startsWith(prefix)));
  const names = allowed.map(tool => tool.slice(prefix.length));
  assert.deepEqual(names, ['search_facts', 'list_facts', 'get_fact', 'get_memory_changes', 'propose_fact']);
  assert.ok(names.every(name => TOOLS.some(tool => tool.name === name)));
});

test('the server in a copy of the folder outside the repository answers over stdio with the tools the MCPB lists', () => {
  const messages = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' }];
  const run = spawnSync(process.execPath, ['--experimental-sqlite', './server/bin/shared-memory.mjs', 'serve', '--client', 'codex'],
    { cwd: copy, env, encoding: 'utf8', input: messages.map(message => JSON.stringify(message) + '\n').join(''), timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies[0].result.serverInfo.version, pkg.version);
  assert.deepEqual(replies[1].result.tools.map(tool => tool.name).sort(), mcpbManifest().tools.map(tool => tool.name).sort());
});

test('each hook command from the copy prints the approved facts in its client format', { skip: process.platform === 'win32' }, async () => {
  const sh = (command, cwd, extra = {}) => {
    const run = spawnSync('sh', ['-c', command], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const plain = spawnSync(process.execPath, ['--experimental-sqlite', join(copy, 'server/bin/shared-memory.mjs'), 'context',
    '--budget', String(CONTEXT_HOOK_BUDGET), '--collection', 'shared'], { env, encoding: 'utf8' }).stdout;
  assert.match(plain, /The fictional Aurora project uses pnpm\./);

  const claude = (await inPlugin('hooks/claude.json')).hooks.SessionStart[0].hooks[0].command;
  assert.equal(sh(claude, dir, { CLAUDE_PLUGIN_ROOT: copy }), plain);

  const [codex] = (await inPlugin('hooks/codex.json')).hooks.SessionStart;
  assert.equal(codex.matcher, 'startup|resume|clear|compact');
  assert.deepEqual(JSON.parse(sh(codex.hooks[0].command, dir, { PLUGIN_ROOT: copy })),
    { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: plain.slice(0, -1) } });

  const antigravity = (await inPlugin('hooks.json'))['shared-memory'].SessionStart[0].command;
  assert.deepEqual(JSON.parse(sh(antigravity, copy)),
    { injectSteps: [{ systemMessage: { systemMessage: plain.slice(0, -1) } }] });
});

test('the MCPB manifest points at the bundled server', () => {
  const manifest = mcpbManifest();
  assert.equal(manifest.manifest_version, '0.3');
  assert.equal(manifest.server.type, 'node');
  assert.ok(existsSync(join(PLUGIN, manifest.server.entry_point)));
  assert.deepEqual(manifest.server.mcp_config, { command: 'node',
    args: [`\${__dirname}/${manifest.server.entry_point}`, 'serve', '--client', 'claude-desktop'] });
  assert.equal(manifest.compatibility.runtimes.node, '>=22.16.0');
  assert.ok(manifest.tools.every(tool => tool.name && tool.description));
});

test('plugins/ stays out of the npm package', () => {
  assert.ok(!pkg.files.some(entry => /^\.?\/?(plugins|\.claude-plugin|\.agents)(\/|$)/.test(entry)));
  const npm = process.env.npm_execpath;
  const [{ files }] = JSON.parse(execFileSync(npm ? process.execPath : 'npm', [...(npm ? [npm] : []), 'pack', '--dry-run', '--offline', '--ignore-scripts', '--json', '--cache', join(dir, 'npm-cache')],
    { cwd: ROOT, env, encoding: 'utf8', shell: !npm && process.platform === 'win32', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }));
  assert.deepEqual(files.map(file => file.path).filter(path => /^(plugins|\.claude-plugin|\.agents)\//.test(path)), []);
});

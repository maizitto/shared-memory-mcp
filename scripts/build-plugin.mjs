#!/usr/bin/env node
/**
 * Generate plugins/shared-memory/: one installable folder for Claude Code, Codex and Antigravity with the local MCP
 * server, a skill and a session-start hook. Everything in it comes from the repository; edit this script, not the folder.
 *
 * Usage: node scripts/build-plugin.mjs           write the folder (extra files are removed)
 *        node scripts/build-plugin.mjs --check   compare without writing; exit 1 naming missing, different or extra files
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LICENSE_FILES, RUNTIME_FILES } from './build-macos-app.mjs';
import { NPX_SPEC, antigravityHookConfig, claudeCodeHookConfig, codexHookConfig, serverArgs } from '../local/config.mjs';
import { AGENT_INSTRUCTIONS } from '../local/instructions.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PLUGIN_PATH = 'plugins/shared-memory';
export const PLUGIN_NAME = 'shared-memory';
export const SERVER_ENTRY = 'server/bin/shared-memory.mjs';
/** Tools an assistant may call without asking: reads and proposals, never the calls that commit a change. */
export const SKILL_TOOLS = ['search_facts', 'list_facts', 'get_fact', 'get_memory_changes', 'propose_fact'];

const DESCRIPTION = 'Memory you control for your AI assistants: they look up approved facts and propose new ones, and nothing is saved until you approve it.';
const SKILL_DESCRIPTION = 'Before advising on a project, tool or preference that may already be decided, or when the owner states a lasting decision, preference or constraint or asks to remember something: look up the reviewed shared memory, or propose a fact for the owner to approve.';
/** Codex passes only some variables to MCP servers: without these the server and the hook could open different memories. */
const LOCATION_VARIABLES = ['SHARED_MEMORY_HOME', 'SHARED_MEMORY_DB', 'SHARED_MEMORY_KEYS_DIR'];

const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

/** The snippet local/config.mjs prints, with a portable program path: "node" from PATH and double quotes. */
const hookSnippet = (config, binPath) => JSON.parse(config({ platform: 'win32', execPath: 'node', binPath }).text);

const server = (rootVariable, client) => ({ command: 'node', args: serverArgs({ binPath: `\${${rootVariable}}/${SERVER_ENTRY}`, client }) });

function readme() {
  return `# Shared Memory plugin

Memory you control for your AI assistants. They look up the facts you approved and propose new ones; nothing is saved
until you approve it yourself.

One install adds three things: a local MCP server, a skill that tells the assistant when to look up and when to propose,
and a session-start hook that loads approved notes. It needs Node.js 22.16 or newer (on 23, 23.11 or newer), available
as \`node\` on your PATH.

## Install

Claude Code 2.1.275 or later:

    /plugin install shared-memory --marketplace maizitto/shared-memory-mcp

Codex:

    codex plugin marketplace add maizitto/shared-memory-mcp
    codex plugin add shared-memory@maizitto

Codex does not run a new hook until you review it with \`/hooks\`. Do review it: in our tests without the notes that the
hook loads, Codex did not look in the memory unless asked.

Antigravity, from a clone of the repository:

    agy plugin install ./plugins/shared-memory

## What it starts

The assistant's client runs \`node server/bin/shared-memory.mjs serve\` from the installed plugin folder, over stdio.
The session-start hook runs the same program with \`context\`, which only reads. The server code is a copy of the
[repository](https://github.com/maizitto/shared-memory-mcp) sources. The plugin installs no packages.

## Where data is stored

In \`~/.shared-memory-mcp\` on your computer (\`SHARED_MEMORY_HOME\` changes the folder). Every assistant that uses this
folder shares the same memory. Removing the plugin does not delete it.

## How to approve

After a proposal the assistant gives you a command. Run it in your own terminal. You can also review at any time with:

    npx -y ${NPX_SPEC} review

The plugin gives the assistant no command that approves. Never ask it to run \`review\`, \`set\`, \`confirm\` or \`ui\`.

## Licence

Apache-2.0, see \`LICENSE\`, \`NOTICE\` and \`THIRD_PARTY.md\` in this folder.
`;
}

function skill() {
  return `---
name: ${PLUGIN_NAME}
description: ${JSON.stringify(SKILL_DESCRIPTION)}
allowed-tools: ${SKILL_TOOLS.map(tool => `mcp__plugin_${PLUGIN_NAME}_${PLUGIN_NAME}__${tool}`).join(', ')}
---

${AGENT_INSTRUCTIONS}`;
}

/** Every file of the plugin folder, by relative path. */
export function pluginFiles(root = ROOT) {
  const read = path => readFileSync(join(root, path));
  const pkg = JSON.parse(read('package.json'));
  const base = { name: PLUGIN_NAME, version: pkg.version, description: DESCRIPTION, author: { name: 'maizitto' } };
  const about = { homepage: pkg.homepage, repository: pkg.repository.url, license: pkg.license };
  const files = new Map();
  for (const path of RUNTIME_FILES) files.set(`server/${path}`, read(path));
  for (const path of LICENSE_FILES) files.set(path, read(path));

  // Claude Code would load hooks/hooks.json by itself, but Antigravity warns about that name: use another and declare it.
  files.set('.claude-plugin/plugin.json', json({ ...base, ...about, hooks: './hooks/claude.json', mcpServers: { [PLUGIN_NAME]: server('CLAUDE_PLUGIN_ROOT', 'claude-code') } }));
  files.set('hooks/claude.json', json(hookSnippet(claudeCodeHookConfig, `\${CLAUDE_PLUGIN_ROOT}/${SERVER_ENTRY}`)));

  // No root .mcp.json: Claude Code would load it as a second server.
  files.set('.codex-plugin/plugin.json', json({ ...base, ...about, skills: './skills/', mcpServers: './codex.mcp.json', hooks: './hooks/codex.json',
    interface: { displayName: 'Shared Memory', shortDescription: 'Memory you control for AI assistants', longDescription: DESCRIPTION,
      developerName: 'maizitto', category: 'Productivity', capabilities: ['Read', 'Write'] } }));
  // Codex does not expand variables in MCP arguments (it does in hook commands): a relative path from the plugin folder.
  files.set('codex.mcp.json', json({ mcpServers: { [PLUGIN_NAME]: { command: 'node', args: serverArgs({ binPath: `./${SERVER_ENTRY}`, client: 'codex' }),
    cwd: '.', env_vars: LOCATION_VARIABLES } } }));
  files.set('hooks/codex.json', json(hookSnippet(codexHookConfig, `\${PLUGIN_ROOT}/${SERVER_ENTRY}`)));

  files.set('.antigravity-plugin/plugin.json', json(base));
  files.set('mcp_config.json', json({ mcpServers: { [PLUGIN_NAME]: server('PLUGIN_ROOT', 'antigravity') } }));
  // Antigravity runs hooks from the plugin folder, so the path is relative.
  files.set('hooks.json', json(hookSnippet(antigravityHookConfig, SERVER_ENTRY)));

  files.set(`skills/${PLUGIN_NAME}/SKILL.md`, Buffer.from(skill()));
  files.set('README.md', Buffer.from(readme()));
  return files;
}

/** Relative paths of everything that is not a folder. Finder's .DS_Store is not part of the plugin. */
export function listFiles(dir, prefix = '') {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? listFiles(join(dir, entry.name), `${prefix}${entry.name}/`)
    : entry.name === '.DS_Store' && entry.isFile() ? [] : [{ path: prefix + entry.name, regular: entry.isFile() }])
    .sort((a, b) => a.path < b.path ? -1 : 1);
}

export function checkPlugin({ root = ROOT, dir = join(root, PLUGIN_PATH) } = {}) {
  const expected = pluginFiles(root);
  const present = new Map(listFiles(dir).map(file => [file.path, file.regular]));
  const missing = [...expected.keys()].filter(path => !present.has(path)).sort();
  const different = [...expected].filter(([path, bytes]) => present.has(path) && !(present.get(path) && readFileSync(join(dir, path)).equals(bytes)))
    .map(([path]) => path).sort();
  const extra = [...present.keys()].filter(path => !expected.has(path)).sort();
  return { ok: !(missing.length || different.length || extra.length), missing, different, extra, files: expected.size };
}

export function staleMessage({ missing, different, extra }) {
  return [`${PLUGIN_PATH} is stale: run "npm run build:plugin".`,
    ...Object.entries({ missing, different, extra }).flatMap(([kind, paths]) => paths.map(path => `  ${kind}: ${path}`))].join('\n');
}

export function writePlugin({ root = ROOT, dir = join(root, PLUGIN_PATH) } = {}) {
  const expected = pluginFiles(root);
  for (const { path, regular } of listFiles(dir)) {
    if (regular && expected.has(path)) continue;
    rmSync(join(dir, path));
    // Drop folders this removal emptied.
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      try { rmdirSync(join(dir, parent)); } catch { break; }
    }
  }
  for (const [path, bytes] of expected) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  return { files: expected.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const result = checkPlugin();
    if (!result.ok) { console.error(staleMessage(result)); process.exitCode = 1; }
    else console.log(`${PLUGIN_PATH} is up to date (${result.files} files).`);
  } else console.log(`Wrote ${writePlugin().files} files to ${PLUGIN_PATH}.`);
}

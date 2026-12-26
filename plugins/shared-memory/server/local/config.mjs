/** Ready-to-paste client configuration with resolved absolute paths. Nothing here touches a client's own settings. */
import { fileURLToPath } from 'node:url';
import { realpathSync, existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DEFAULT_COLLECTION, defaultDatabasePath, defaultKeysDir, parseCollections } from './db.mjs';

export const CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'codex', 'opencode', 'antigravity', 'json'];
export const BIN_PATH = fileURLToPath(new URL('../bin/shared-memory.mjs', import.meta.url));

const shellQuote = value => /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
// PowerShell, cmd and Git Bash all accept double quotes; Windows paths cannot contain them.
// A leading @ must be quoted: PowerShell reads it as splatting.
export const windowsQuote = value => !value.startsWith('@') && /^[A-Za-z0-9_./:=@+-]+$/.test(value) ? value : `"${value}"`;
const tomlString = value => JSON.stringify(value);

/** What "npx" runs when this copy lives in npm's temporary cache, whose path does not survive. */
// Not on npm yet: switch to '@maizitto/shared-memory-mcp' only after the first `npm publish`.
export const NPX_SPEC = 'github:maizitto/shared-memory-mcp';
export const isNpxCachePath = path => String(path).split(/[\\/]/).includes('_npx');

/** The program and leading arguments that start this CLI again later: node + bin, or npx from a temporary cache. */
export function launcher({ execPath = stableNodePath(), binPath = BIN_PATH } = {}) {
  if (!isNpxCachePath(binPath)) return { command: execPath, prefix: [binPath] };
  const npx = join(dirname(execPath), process.platform === 'win32' ? 'npx.cmd' : 'npx');
  return { command: existsSync(npx) ? npx : 'npx', prefix: ['-y', NPX_SPEC] };
}

const shellCommand = (words, platform = process.platform) => words.map(platform === 'win32' ? windowsQuote : shellQuote).join(' ');
/** PowerShell reads a quoted first word as text, not as a program, so Windows commands start with a bare name from PATH. */
const programName = (command, binPath, platform) => platform !== 'win32' ? command : isNpxCachePath(binPath) ? 'npx' : 'node';

/**
 * The command the owner can paste to review proposals. Options are added only when they differ from what a plain
 * "review" would use in a shell without SHARED_MEMORY_* variables, and paths are made absolute.
 */
export function reviewCommand({ binPath = BIN_PATH, execPath, database, collection, keysDir, platform = process.platform } = {}) {
  const { command, prefix } = launcher({ execPath, binPath });
  const words = [programName(command, binPath, platform), ...prefix, 'review'];
  if (database && database !== ':memory:' && resolve(database) !== resolve(defaultDatabasePath({}))) words.push('--db', resolve(database));
  // Without the same keystore, a review would not find the signing key.
  if (keysDir && resolve(keysDir) !== resolve(defaultKeysDir({}))) words.push('--keys-dir', resolve(keysDir));
  if (collection) {
    const cols = parseCollections(collection);
    if (cols.length > 1 || cols[0] !== DEFAULT_COLLECTION) words.push('--collection', cols.join(','));
  }
  return shellCommand(words, platform);
}

export const CONTEXT_HOOK_BUDGET = 1500;

function contextHookHandlers({ execPath, binPath = BIN_PATH, database, collection, workspace, platform = process.platform, extraArgs = [] } = {}) {
  const { command, prefix } = launcher({ execPath, binPath });
  const db = database ? ['--db', database === ':memory:' ? database : resolve(database)] : [];
  // Witness paths are relative to one project, so the workspace is written as an absolute path.
  const project = workspace ? ['--workspace', resolve(workspace)] : [];
  // One hook per collection, always named: "context" serves a single collection.
  return (collection ? parseCollections(collection) : [DEFAULT_COLLECTION]).map(name => ({ type: 'command',
    command: shellCommand([programName(command, binPath, platform), ...prefix, 'context', '--budget', String(CONTEXT_HOOK_BUDGET), ...db, '--collection', name, ...project, ...extraArgs]
      .map(word => platform === 'win32' ? word.replaceAll('\\', '/') : word), platform) }));
}

/** A Claude Code settings.json snippet that loads approved facts when a session starts. Printed only, never written. */
export function claudeCodeHookConfig(options = {}) {
  const hooks = contextHookHandlers(options);
  return { title: options.workspace ? "Claude Code: merge into this project's .claude/settings.json (the workspace check is for one project)"
      : 'Claude Code: merge into ~/.claude/settings.json (all projects) or .claude/settings.json (one project)',
    text: JSON.stringify({ hooks: { SessionStart: [{ hooks }] } }, null, 2) };
}

/** An Antigravity hooks.json snippet that loads approved facts when a session starts. Printed only, never written. */
export function antigravityHookConfig(options = {}) {
  const handlers = contextHookHandlers({ ...options, extraArgs: ['--hook', 'antigravity'] });
  return { title: options.workspace ? "Antigravity: merge the \"shared-memory\" key into this project's .agents/hooks.json (the workspace check is for one project)"
      : 'Antigravity: merge the "shared-memory" key into ~/.gemini/config/hooks.json (all projects) or .agents/hooks.json (one project)',
    text: JSON.stringify({ 'shared-memory': { SessionStart: handlers } }, null, 2) };
}

/** A Codex CLI hooks.json snippet that loads approved facts when a session starts. Printed only, never written. */
export function codexHookConfig(options = {}) {
  const hooks = contextHookHandlers({ ...options, extraArgs: ['--hook', 'codex'] });
  const where = options.workspace ? "Codex CLI: merge into this project's .codex/hooks.json, in a trusted project (the workspace check is for one project)"
    : 'Codex CLI: merge into ~/.codex/hooks.json (all projects) or .codex/hooks.json (one trusted project)';
  return { title: `${where}\n# Codex skips a new or changed hook, with no visible warning, until you review it with /hooks in Codex.`,
    text: JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup|resume|clear|compact', hooks }] } }, null, 2) };
}

/** Manual one-shot stdio client for the disposable Studio demo, never a personal client setup. */
export function fictionalDemoProposal(database, keysDir) {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_fact',
    arguments: { collection: DEFAULT_COLLECTION, operation: 'put', fact_id: 'onboarding.preference', expected_version: 0,
      content: 'In the fictional demo, I prefer morning training.', source: 'fictional getting-started example' } } });
  const args = [stableNodePath(), BIN_PATH, 'serve', '--client', 'fictional-demo', '--db', database, '--keys-dir', keysDir,
    '--collection', DEFAULT_COLLECTION, '--attestation', 'off', '--no-anchors', '--ollama', ''];
  return `test -f ${shellQuote(database)} && printf '%s\\n' ${shellQuote(request)} | ${args.map(shellQuote).join(' ')}`;
}

/**
 * Package managers install Node in a versioned folder (Homebrew: .../Cellar/node@22/22.22.2/bin/node) that
 * disappears on upgrade. Prefer the stable entry on PATH when it is the same Node.
 */
export function stableNodePath(execPath = process.execPath, searchPath = process.env.PATH ?? '') {
  let real; try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of searchPath.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try { if (existsSync(candidate) && realpathSync(candidate) === real) return candidate; } catch { /* next */ }
  }
  return execPath;
}

export function serverArgs({ binPath = BIN_PATH, client, database, collection, ollama, ollamaHost, allowRemoteOllama }) {
  const args = [binPath, 'serve', '--client', client];
  if (database) args.push('--db', database);
  if (collection) {
    const cols = parseCollections(collection);
    if (cols.length > 1 || cols[0] !== DEFAULT_COLLECTION) args.push('--collection', cols.join(','));
  }
  if (ollama) {
    args.push('--ollama', String(ollama).trim());
    if (ollamaHost) args.push('--ollama-host', String(ollamaHost).trim());
    if (allowRemoteOllama) args.push('--allow-remote-ollama');
  }
  return args;
}

/** A GUI client starts with a minimal PATH, so the command is the absolute path of this Node. */
export function clientConfig(kind, { execPath = stableNodePath(), binPath = BIN_PATH, database, collection, ollama, ollamaHost, allowRemoteOllama, platform = process.platform } = {}) {
  if (!CLIENTS.includes(kind)) throw new Error(`Unknown client "${kind}". Choose one of: ${CLIENTS.join(', ')}.`);
  const client = kind === 'json' ? 'my-assistant' : kind;
  const { command, prefix } = launcher({ execPath, binPath });
  const args = [...prefix, ...serverArgs({ binPath, client, database, collection, ollama, ollamaHost, allowRemoteOllama }).slice(1)];
  const json = JSON.stringify({ mcpServers: { 'shared-memory': { command, args } } }, null, 2);
  switch (kind) {
    case 'claude-code':
      return { title: 'Claude Code (run once in a terminal; --scope user makes it available in every project)',
        text: `claude mcp add --scope user shared-memory -- ${shellCommand([command, ...args], platform)}` };
    case 'claude-desktop':
      return { title: 'Claude Desktop: add to claude_desktop_config.json (Settings > Developer > Edit Config), then restart', text: json };
    case 'cursor':
      return { title: 'Cursor: add to ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project)', text: json };
    case 'codex':
      return { title: 'Codex: add to ~/.codex/config.toml',
        text: `[mcp_servers.shared-memory]\ncommand = ${tomlString(command)}\nargs = [${args.map(tomlString).join(', ')}]` };
    case 'opencode':
      return { title: 'OpenCode: add to opencode.json (one project) or ~/.config/opencode/opencode.json (all projects)',
        text: JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: { 'shared-memory': { type: 'local', command: [command, ...args], enabled: true } } }, null, 2) };
    case 'antigravity':
      return { title: 'Antigravity: add to ~/.gemini/config/mcp_config.json', text: json };
    default:
      return { title: 'Any client that starts MCP servers over stdio', text: json };
  }
}

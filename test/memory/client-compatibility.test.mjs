/**
 * Assistant compatibility evidence: generated config contract for every CLIENTS entry, extracted Node + repo bin
 * (no shell, no external client) and a real local MCP stdio process on a fictional temporary SQLite file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, chmod, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLIENTS, clientConfig } from '../../local/config.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, 'bin', 'shared-memory.mjs');
const SECRET_PATTERNS = /(?:ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|pmm_[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._-]{8,}|SHARED_MEMORY_KEY_PASSPHRASE\s*=)/;
const expectedClientLabel = kind => kind === 'json' ? 'my-assistant' : kind;

/** POSIX single-quote aware word splitter for the generated claude-code command line (never runs a shell). */
function parseShellWords(input) {
  const words = [];
  let word = '', inSingle = false, has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else { word += ch; has = true; }
      continue;
    }
    if (ch === "'") { inSingle = true; has = true; continue; }
    if (ch === '\\') {
      if (i + 1 >= input.length) throw new Error('dangling backslash');
      word += input[++i]; has = true; continue;
    }
    if (/\s/.test(ch)) {
      if (has) { words.push(word); word = ''; has = false; }
      continue;
    }
    word += ch; has = true;
  }
  if (inSingle) throw new Error('unterminated single quote');
  if (has) words.push(word);
  return words;
}

/** Parse only the exact formats emitted by clientConfig; returns the Node command and argv without executing anything. */
function extractClientConfig(kind, text) {
  const expectedArgs = (command, args, client) => {
    assert.equal(args[0].endsWith('shared-memory.mjs'), true, `${kind}: bin path`);
    assert.equal(args[1], 'serve', `${kind}: serve subcommand`);
    assert.equal(args[2], '--client', `${kind}: client flag`);
    assert.equal(args[3], client, `${kind}: client label`);
    return { command, args };
  };
  if (kind === 'claude-code') {
    const words = parseShellWords(text);
    assert.deepEqual(words.slice(0, 7), ['claude', 'mcp', 'add', '--scope', 'user', 'shared-memory', '--'], kind);
    const command = words[7];
    const args = words.slice(8);
    // The client launcher (`claude`) is never executed; only the trailing Node + repository bin are extracted.
    assert.equal(words.length >= 10, true);
    return expectedArgs(command, args, expectedClientLabel(kind));
  }
  if (kind === 'opencode') {
    const parsed = JSON.parse(text);
    assert.equal(parsed.$schema, 'https://opencode.ai/config.json');
    assert.equal(Object.hasOwn(parsed, 'mcpServers'), false, 'opencode ignores generic mcpServers JSON');
    const entry = parsed.mcp && parsed.mcp['shared-memory'];
    assert.equal(entry.type, 'local');
    assert.equal(entry.enabled, true);
    assert.equal(Array.isArray(entry.command), true);
    return expectedArgs(entry.command[0], entry.command.slice(1), expectedClientLabel(kind));
  }
  if (kind === 'codex') {
    const lines = text.split('\n');
    assert.equal(lines.length, 3, 'codex minimal TOML shape');
    assert.equal(lines[0], '[mcp_servers.shared-memory]');
    const commandMatch = /^command = (".*")$/.exec(lines[1]);
    assert.ok(commandMatch, 'codex command string');
    const argsMatch = /^args = (\[.*\])$/.exec(lines[2]);
    assert.ok(argsMatch, 'codex args array');
    return expectedArgs(JSON.parse(commandMatch[1]), JSON.parse(argsMatch[1]), expectedClientLabel(kind));
  }
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ['mcpServers']);
  assert.deepEqual(Object.keys(parsed.mcpServers), ['shared-memory']);
  const entry = parsed.mcpServers['shared-memory'];
  assert.deepEqual(Object.keys(entry).sort(), ['args', 'command']);
  return expectedArgs(entry.command, entry.args, expectedClientLabel(kind));
}

test('generated configuration contract for every CLIENTS entry, including paths with spaces (no shell or client execution)', () => {
  assert.deepEqual([...CLIENTS], ['claude-code', 'claude-desktop', 'cursor', 'codex', 'opencode', 'antigravity', 'json']);
  const nodePath = '/opt/Node With Spaces/node';
  const binPath = "/repo with spaces/it's/bin/shared-memory.mjs";
  const database = '/tmp/fictional memory dir/memory ory.db';
  for (const kind of CLIENTS) {
    const { title, text } = clientConfig(kind, { execPath: nodePath, binPath, database, collection: 'shared,aurora' });
    assert.ok(title && title.length > 0, kind);
    const extracted = extractClientConfig(kind, text);
    assert.equal(extracted.command, nodePath, `${kind}: node path`);
    assert.deepEqual(extracted.args, [binPath, 'serve', '--client', expectedClientLabel(kind), '--db', database, '--collection', 'shared,aurora'], `${kind}: argv`);
    assert.doesNotMatch(`${title}\n${text}`, SECRET_PATTERNS, `${kind}: generated snippet contains no secret`);
  }
  assert.throws(() => clientConfig('unknown-client'), /Unknown client/);
});

test('CLI config emits parseable snippets for every CLIENTS entry with a fictional database path with spaces', async () => {
  const database = '/tmp/fictional memory dir/memory ory.db';
  const realNode = await realpath(process.execPath);
  const realCli = await realpath(CLI);
  for (const kind of CLIENTS) {
    const run = spawnSync(process.execPath, [CLI, 'config', kind, '--db', database, '--collection', 'shared,aurora'], {
      encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), LANG: process.env.LANG ?? 'en_US.UTF-8' }
    });
    assert.equal(run.status, 0, `${kind}: ${run.stderr}`);
    assert.equal(run.stderr, '', `${kind}: quiet config output`);
    const lines = run.stdout.trimEnd().split('\n');
    assert.match(lines[0], /^# /, `${kind}: title line`);
    const text = lines.slice(1).join('\n');
    assert.doesNotMatch(`${lines[0]}\n${text}`, SECRET_PATTERNS, `${kind}: no secret`);
    const extracted = extractClientConfig(kind, text);
    assert.equal(await realpath(extracted.command), realNode, `${kind}: stable Node resolves to current Node`);
    assert.equal(await realpath(extracted.args[0]), realCli, `${kind}: repository bin path`);
    assert.equal(extracted.args.includes('--db'), true);
    assert.equal(extracted.args[extracted.args.indexOf('--db') + 1], database, `${kind}: spaced database path preserved`);
    assert.deepEqual(extracted.args.slice(extracted.args.indexOf('--collection'), extracted.args.indexOf('--collection') + 2), ['--collection', 'shared,aurora'], `${kind}: collection`);
  }
});

function startStdio(command, args, env) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
  let buffer = '', stderr = '', nextId = 0;
  const waiting = new Map();
  let closed = false;
  const failAll = error => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { failAll(new Error(`non-JSON stdout: ${line.slice(0, 120)}`)); return; }
      const pending = waiting.get(message.id);
      if (pending) { waiting.delete(message.id); pending.resolve(message); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => { closed = true; if (code !== 0) failAll(new Error(`server exited ${code}: ${stderr}`)); });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, 10000);
    waiting.set(id, { resolve: message => { clearTimeout(timer); resolve(message); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const close = () => new Promise(resolve => {
    if (closed) { resolve(); return; }
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.stdin.end();
  });
  return { request, stderr: () => stderr, close };
}

test('every generated snippet launches the validated Node + repository bin over stdio on a fictional SQLite path with spaces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'client compatibility '));
  const home = join(dir, 'home'), keysDir = join(dir, 'keys');
  await mkdir(home, { recursive: true });
  await mkdir(keysDir, { recursive: true });
  await chmod(keysDir, 0o700);
  const dbPath = join(dir, 'fictional memory.db');
  const nodeDir = join(dir, 'node binary'), repoDir = join(dir, 'repo with spaces'), binDir = join(repoDir, 'bin');
  await mkdir(nodeDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  const nodeLink = join(nodeDir, 'node program');
  const binLink = join(binDir, 'shared-memory.mjs');
  await symlink(process.execPath, nodeLink);
  await symlink(CLI, binLink);
  const realNode = await realpath(process.execPath), realCli = await realpath(CLI);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir(), LANG: process.env.LANG ?? 'en_US.UTF-8', SHARED_MEMORY_KEYS_DIR: keysDir };
  const db = await openLocalDb(dbPath);
  try {
    const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
    await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'shared.compat', content: 'Fictional shared compatibility fact.', expected_version: 0, source: 'fictional fixture' });
    await saveFactDirect(db, owner, { collection: 'aurora', fact_id: 'aurora.private', content: 'Fictional aurora fact outside grant.', expected_version: 0, source: 'fictional fixture' });
  } finally { db.close(); }
  try {
    for (const kind of CLIENTS) {
      const { text } = clientConfig(kind, { execPath: nodeLink, binPath: binLink, database: dbPath, collection: 'shared' });
      assert.doesNotMatch(text, SECRET_PATTERNS, `${kind}: no secrets in snippet`);
      const extracted = extractClientConfig(kind, text);
      assert.equal(await realpath(extracted.command), realNode, `${kind}: extracted executable is the current Node`);
      assert.equal(await realpath(extracted.args[0]), realCli, `${kind}: extracted bin is this repository's bin`);
      assert.equal(extracted.args[1], 'serve');
      assert.equal(extracted.args.includes(dbPath), true, `${kind}: database path with spaces is one argv entry`);
      const server = startStdio(extracted.command, extracted.args, env);
      try {
        const init = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: `compat-${kind}`, version: '0' } });
        assert.equal(init.error, undefined, `${kind}: initialize error`);
        assert.equal(init.result.protocolVersion, '2025-06-18');
        assert.equal(init.result.serverInfo.name, 'shared-memory-mcp');
        assert.match(init.result.instructions, /Authorized collection\(s\): shared/);
        assert.doesNotMatch(init.result.instructions, /\bD1\b|review_url/);
        const tools = await server.request('tools/list', {});
        assert.equal(tools.error, undefined, `${kind}: tools/list error`);
        const names = tools.result.tools.map(tool => tool.name).sort();
        assert.deepEqual(names, ['delete_fact', 'get_fact', 'get_memory_changes', 'list_facts', 'propose_fact', 'put_fact', 'search_facts'], `${kind}: tools`);
        assert.equal(names.some(name => /approve|purge|export|restore/.test(name)), false);
        const listed = await server.request('tools/call', { name: 'list_facts', arguments: { collection: 'shared' } });
        assert.equal(listed.result.isError, false, `${kind}: authorized list_facts`);
        const facts = listed.result.structuredContent.facts;
        assert.equal(facts.some(fact => fact.id === 'shared.compat' && fact.content === 'Fictional shared compatibility fact.'), true, `${kind}: shared fact visible`);
        const fetched = await server.request('tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'shared.compat' } });
        assert.equal(fetched.result.isError, false, `${kind}: authorized get_fact`);
        assert.equal(fetched.result.structuredContent.content, 'Fictional shared compatibility fact.');
        const deniedRead = await server.request('tools/call', { name: 'list_facts', arguments: { collection: 'aurora' } });
        assert.equal(deniedRead.result.isError, true, `${kind}: out-of-grant read denied`);
        assert.equal(deniedRead.result.structuredContent.error, 'FORBIDDEN');
        assert.doesNotMatch(JSON.stringify(deniedRead), /aurora\.private|Fictional aurora fact outside grant/, `${kind}: denied read leaks nothing`);
        const deniedWrite = await server.request('tools/call', { name: 'propose_fact', arguments: { collection: 'aurora', fact_id: 'denied.fact', operation: 'put', expected_version: 0, content: 'Fictional denied proposal.', source: 'fixture' } });
        assert.equal(deniedWrite.result.isError, true, `${kind}: out-of-grant write denied`);
        assert.equal(deniedWrite.result.structuredContent.error, 'FORBIDDEN');
        assert.doesNotMatch(JSON.stringify({ init, tools, listed, fetched, deniedRead, deniedWrite }) + server.stderr(), SECRET_PATTERNS, `${kind}: protocol/stderr contain no secrets`);
      } finally { await server.close(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

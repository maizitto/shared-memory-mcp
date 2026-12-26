#!/usr/bin/env node
/**
 * Build .artifacts/shared-memory-mcp-<version>.mcpb, the one-file bundle for Claude Desktop: a zip with manifest.json,
 * the same server files and licences as the plugin folder. Needs the system "zip". Nothing is downloaded.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LICENSE_FILES } from './build-macos-app.mjs';
import { PLUGIN_NAME, ROOT, SERVER_ENTRY, pluginFiles } from './build-plugin.mjs';
import { serverArgs } from '../local/config.mjs';
import { TOOLS } from '../src/memory/mcp.mjs';

export function mcpbManifest(pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')), tools = TOOLS) {
  return {
    manifest_version: '0.3',
    name: PLUGIN_NAME,
    display_name: 'Shared Memory',
    version: pkg.version,
    description: pkg.description,
    author: { name: 'maizitto' },
    repository: { type: 'git', url: pkg.repository.url },
    license: pkg.license,
    server: {
      type: 'node',
      entry_point: SERVER_ENTRY,
      mcp_config: { command: 'node', args: serverArgs({ binPath: `\${__dirname}/${SERVER_ENTRY}`, client: 'claude-desktop' }) }
    },
    tools: tools.map(({ name, description }) => ({ name, description })),
    compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=22.16.0' } }
  };
}

export function buildMcpb({ root = ROOT, out } = {}) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const target = out ?? join(root, '.artifacts', `shared-memory-mcp-${pkg.version}.mcpb`);
  const files = new Map([...pluginFiles(root)].filter(([path]) => path.startsWith('server/') || LICENSE_FILES.includes(path)));
  files.set('manifest.json', Buffer.from(JSON.stringify(mcpbManifest(pkg), null, 2) + '\n'));
  const names = [...files.keys()].sort();
  mkdirSync(dirname(target), { recursive: true });
  const stage = mkdtempSync(join(dirname(target), 'mcpb-stage-'));
  try {
    // Fixed times, modes and order, so the same sources give the same bytes.
    const stamp = new Date('2000-01-01T00:00:00Z');
    for (const name of names) {
      const path = join(stage, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, files.get(name));
      chmodSync(path, 0o644);
      utimesSync(path, stamp, stamp);
    }
    rmSync(target, { force: true }); // zip would update an old archive and keep stale entries
    execFileSync('zip', ['-X', '-q', target, ...names], { cwd: stage, env: { ...process.env, TZ: 'UTC' } });
  } finally { rmSync(stage, { recursive: true, force: true }); }
  const bytes = readFileSync(target);
  return { path: target, size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), files: names.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(buildMcpb()));

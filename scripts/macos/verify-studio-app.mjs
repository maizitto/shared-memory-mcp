#!/usr/bin/env node
/**
 * Reproducible verification for the built Memory Studio.app and DMG (macOS host architecture).
 *
 * Checks: bundle allowlist/architecture/system dylibs/Node license/hash, ad-hoc signature, hdiutil verify,
 * DMG mount + Applications symlink + detach, real WKWebView navigation/POST/import/file/clipboard/download and
 * native-wrapper Done removal against a temporary fictional database using the app payload mounted from the DMG,
 * native menu-bar/window/notification/helper lifecycle harness, app child-process lifecycle (graceful quit, Cmd+Q
 * termination path, parent SIGKILL without orphans) and an independent MCP stdio server on the same DB after quit
 * (tools/list 7, real read + propose), proving quit never stops independent MCP stdio servers. Never uses the personal DB.
 *
 * Usage: node scripts/macos/verify-studio-app.mjs
 */
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_FILES, LICENSE_FILES, NODE_VERSION, macosBuildNumber } from '../build-macos-app.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ARTIFACTS = join(ROOT, '.artifacts');
const VERIFY_DIR = join(ARTIFACTS, 'macos-verify');
const VERSION = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version;
const arch = process.arch;

const fail = message => { throw new Error(message); };
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const runText = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed (${result.status}): ${(result.stderr || result.stdout || '').trim().slice(0, 800)}`);
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(50);
  }
  fail(`timed out waiting for ${label}`);
}

if (process.platform !== 'darwin') fail('verify-studio-app.mjs runs on macOS only.');
if (!['arm64', 'x64'].includes(arch)) fail(`Unsupported architecture: ${arch}`);

const appPath = join(ARTIFACTS, 'Memory Studio.app');
const dmgPath = join(ARTIFACTS, `Memory-Studio-${VERSION}-${arch}.dmg`);
const buildJsonPath = join(ARTIFACTS, `Memory-Studio-${VERSION}-${arch}.build.json`);
if (!existsSync(appPath) || !existsSync(dmgPath)) fail('Build artifacts missing. Run: node scripts/build-macos-app.mjs');
const buildSummary = existsSync(buildJsonPath) ? JSON.parse(await readFile(buildJsonPath, 'utf8')) : null;

await rm(VERIFY_DIR, { recursive: true, force: true });
await mkdir(VERIFY_DIR, { recursive: true, mode: 0o700 });

const result = {
  app: appPath,
  dmg: dmgPath,
  arch,
  checks: {},
  harness: null,
  lifecycle: {},
  dmg_bytes: statSync(dmgPath).size,
  dmg_sha256: await sha256(dmgPath)
};

// ------------------------------------------------------------------ 1. App bundle structure, allowlist, code, signature
const expectedFiles = new Set(['Contents/Info.plist', 'Contents/MacOS/Memory Studio', 'Contents/Resources/AppIcon.icns',
  'Contents/Resources/node/bin/node', `Contents/Resources/licenses/Node-v${NODE_VERSION}-LICENSE.txt`,
  'Contents/_CodeSignature/CodeResources']);
for (const file of RUNTIME_FILES) expectedFiles.add(`Contents/Resources/app/${file}`);
expectedFiles.add('Contents/Resources/app/scripts/macos/studio-entrypoint.mjs');
for (const file of LICENSE_FILES) expectedFiles.add(`Contents/Resources/licenses/${file.replace(/\//g, '-')}`);

async function listFiles(directory, prefix = '') {
  const out = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isSymbolicLink()) fail(`Unexpected symlink in bundle: ${rel}`);
    if (entry.isDirectory()) out.push(...await listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}
const actualFiles = (await listFiles(appPath)).sort();
const expectedSorted = [...expectedFiles].sort();
if (actualFiles.join('\n') !== expectedSorted.join('\n')) {
  const missing = expectedSorted.filter(file => !actualFiles.includes(file));
  const extra = actualFiles.filter(file => !expectedFiles.has(file));
  fail(`Bundle allowlist mismatch. missing=${missing.join(',')} extra=${extra.join(',')}`);
}
for (const file of actualFiles) {
  if (/(?:^|\/)(?:test|tests|fixtures|evals|docs|node_modules|\.git)(?:\/|$)|\.(?:db|sqlite|sqlite3|token|pem|key|env|log)$/i.test(file)) {
    fail(`Forbidden file in bundle: ${file}`);
  }
}
result.checks.bundle_allowlist = { ok: true, files: actualFiles.length };

const info = JSON.parse(runText('plutil', ['-convert', 'json', '-o', '-', join(appPath, 'Contents/Info.plist')]));
if (info.CFBundleIdentifier !== 'org.shared-memory-mcp.memory-studio') fail('Unexpected bundle identifier.');
if (info.CFBundleShortVersionString !== VERSION) fail('Bundle version mismatch.');
if (info.CFBundleVersion !== macosBuildNumber(VERSION)) fail('Bundle build number mismatch.');
if (info.CFBundleExecutable !== 'Memory Studio') fail('Unexpected executable name.');
if (info.NSAppTransportSecurity?.NSAllowsArbitraryLoads) fail('ATS arbitrary loads must not be allowed.');
if (info.NSAppTransportSecurity?.NSAllowsLocalNetworking !== true) fail('ATS local networking allowance missing.');
result.checks.info_plist = { ok: true, version: info.CFBundleShortVersionString, build_number: info.CFBundleVersion, min_system: info.LSMinimumSystemVersion, ats_local_only: true };

const appExecutable = join(appPath, 'Contents/MacOS/Memory Studio');
const nodeBinary = join(appPath, 'Contents/Resources/node/bin/node');
if (runText('lipo', ['-archs', appExecutable]).trim() !== arch) fail('App executable architecture mismatch.');
if (runText('lipo', ['-archs', nodeBinary]).trim() !== arch) fail('Bundled Node architecture mismatch.');
const nodeLinks = runText('otool', ['-L', nodeBinary]).split('\n').slice(1).map(line => line.trim().split(' ')[0]).filter(Boolean);
for (const link of nodeLinks) if (!link.startsWith('/System/') && !link.startsWith('/usr/lib/')) fail(`Bundled Node links non-system dylib: ${link}`);
if (runText(nodeBinary, ['--version']).trim() !== `v${NODE_VERSION}`) fail('Bundled Node version mismatch.');
const nodeBinaryHash = await sha256(nodeBinary);
if (buildSummary && buildSummary.node_binary_sha256 !== nodeBinaryHash) fail('Bundled Node hash does not match build report.');
const nodeLicense = await readFile(join(appPath, `Contents/Resources/licenses/Node-v${NODE_VERSION}-LICENSE.txt`), 'utf8');
if (!nodeLicense.includes('Node.js is licensed for use as follows')) fail('Bundled Node license missing.');
const projectLicenses = ['LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'InterTight-OFL.txt', 'IBMPlexMono-OFL.txt'];
for (const license of projectLicenses) {
  const exists = actualFiles.some(file => file.startsWith('Contents/Resources/licenses/') && file.includes(license));
  if (!exists) fail(`Missing license in bundle: ${license}`);
}
if (!existsSync(join(appPath, 'Contents/Resources/AppIcon.icns'))) fail('App icon missing.');
result.checks.architecture_and_licenses = { ok: true, arch, node_version: `v${NODE_VERSION}`, node_sha256: nodeBinaryHash, node_links: nodeLinks, node_license: true };

runText('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
const appSignature = runText('codesign', ['-dv', '--verbose=4', appPath]);
if (!/Signature=adhoc/.test(appSignature)) fail('App is not ad-hoc signed.');
if (/Authority=Developer ID Application/.test(appSignature)) fail('App unexpectedly has a Developer ID signature.');
const nodeSignature = runText('codesign', ['-dv', '--verbose=4', nodeBinary]);
const nodeSignatureKind = /TeamIdentifier=HX7739G8FX/.test(nodeSignature) ? 'official-developer-id' : 'adhoc';
result.checks.signature = { ok: true, app: 'adhoc', node: nodeSignatureKind, notarized: false };

// ------------------------------------------------------------------ 2. DMG verify, mount, payload checks, detach
const verifyOutput = runText('hdiutil', ['verify', dmgPath]);
if (!/VALID/.test(verifyOutput) && !/verificato/i.test(verifyOutput)) fail('hdiutil verify did not report a valid checksum.');
const shaFile = await readFile(`${dmgPath}.sha256`, 'utf8');
if (!shaFile.startsWith(result.dmg_sha256)) fail('DMG .sha256 file mismatch.');
if (buildSummary && buildSummary.dmg_sha256 !== result.dmg_sha256) fail('DMG hash differs from build report.');
result.checks.dmg_verify = { ok: true, bytes: result.dmg_bytes, sha256: result.dmg_sha256, sha256_file: `${dmgPath}.sha256` };

// Use the existing fictional smoke fixture when present; create it only if missing. Never reset it on verification.
const fixtureDb = join(ROOT, '.artifacts/studio-smoke/memory.db');
if (!existsSync(fixtureDb)) runText(process.execPath, [join(ROOT, 'scripts/studio-smoke.mjs')], { cwd: ROOT });
if (!existsSync(fixtureDb)) fail('Fictional smoke fixture was not created.');

const temp = await mkdtemp(join(tmpdir(), 'memory-studio-verify-'));
const harnessDb = join(temp, 'fictional-harness.db');
const downloads = join(temp, 'downloads');
await copyFile(fixtureDb, harnessDb);
await mkdir(downloads, { recursive: true });

// Compile the out-of-bundle WKWebView and native lifecycle harnesses from the real app Swift sources.
const harnessBin = join(VERIFY_DIR, 'verify-harness');
const swiftSources = [
  'scripts/macos/app/StudioController.swift',
  'scripts/macos/app/StudioWebView.swift',
  'scripts/macos/app/TestDatabase.swift',
  'scripts/macos/verify-harness.swift'
].map(file => join(ROOT, file));
runText('swiftc', ['-O', '-swift-version', '5', '-target', `${arch}-apple-macos13.0`,
  '-framework', 'SwiftUI', '-framework', 'WebKit', '-framework', 'AppKit', '-module-name', 'StudioSmoke',
  '-o', harnessBin, ...swiftSources]);

const lifecycleBin = join(VERIFY_DIR, 'verify-lifecycle-harness');
const lifecycleSources = [
  'scripts/macos/app/StudioController.swift',
  'scripts/macos/app/StudioWebView.swift',
  'scripts/macos/app/StudioRootView.swift',
  'scripts/macos/app/StudioWindowManager.swift',
  'scripts/macos/app/StudioMainMenu.swift',
  'scripts/macos/app/StudioMenuBar.swift',
  'scripts/macos/app/StudioNotifications.swift',
  'scripts/macos/app/TestDatabase.swift',
  'scripts/macos/verify-lifecycle-harness.swift'
].map(file => join(ROOT, file));
runText('swiftc', ['-O', '-swift-version', '5', '-target', `${arch}-apple-macos13.0`,
  '-framework', 'SwiftUI', '-framework', 'WebKit', '-framework', 'AppKit', '-framework', 'UserNotifications',
  '-module-name', 'StudioLifecycle', '-o', lifecycleBin, ...lifecycleSources]);

async function expectedCounts(dbFile) {
  const script = `
    import { openLocalDb, discoverCollections } from './local/db.mjs';
    import { ownerPrincipal } from './local/runtime.mjs';
    import { collectionsModel } from './local/studio/read-model.mjs';
    const db = await openLocalDb(process.argv[1]);
    try {
      const cols = await discoverCollections(db);
      const model = await collectionsModel(db, ownerPrincipal({ collections: cols }), {});
      process.stdout.write(JSON.stringify({ facts: model.reduce((a, c) => a + c.facts, 0), pending: model.reduce((a, c) => a + c.pending, 0) }));
    } finally { db.close(); }
  `;
  return JSON.parse(runText(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, dbFile], { cwd: ROOT }));
}

function startMcpStdio(dbFile) {
  const child = spawn(process.execPath, [join(ROOT, 'bin/shared-memory.mjs'), 'serve', '--db', dbFile,
    '--collection', 'shared,project,work', '--client', 'fictional-independent-verify'], {
    cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '';
  const lines = [];
  let stderr = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) lines.push(line);
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  let nextId = 1;
  const rpc = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    const message = await waitFor(() => {
      if (!lines.length) return null;
      const parsed = JSON.parse(lines[0]);
      if (parsed.id !== id) return null;
      lines.shift();
      return parsed;
    }, 8000, `MCP stdio response for ${method}`);
    if (message.error) fail(`MCP ${method} error: ${JSON.stringify(message.error)}`);
    return message.result;
  };
  return {
    child,
    rpc,
    stderr: () => stderr,
    call: async (name, args) => {
      const result = await rpc('tools/call', { name, arguments: args });
      const data = result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? '{}');
      return { ...data, isError: result.isError };
    },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null ? true : null, 5000, 'independent MCP stdio exit').catch(() => null);
        if (!exited) child.kill('SIGKILL');
      }
      return { exit_code: child.exitCode, signal: child.signalCode };
    }
  };
}

async function exerciseIndependentMcp(dbFile, existing = null) {
  const mcp = existing ?? startMcpStdio(dbFile);
  const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18' });
  if (!init?.serverInfo?.name) fail('independent MCP initialize failed');
  const tools = await mcp.rpc('tools/list');
  const toolNames = (tools.tools ?? []).map(tool => tool.name).sort();
  if (toolNames.length !== 7) fail(`independent MCP tools/list expected 7 tools, got ${toolNames.length}: ${toolNames.join(',')}`);
  for (const expected of ['propose_fact', 'put_fact', 'delete_fact', 'get_fact', 'list_facts', 'get_memory_changes', 'search_facts']) {
    if (!toolNames.includes(expected)) fail(`independent MCP tools/list missing ${expected}`);
  }
  const fact = await mcp.call('get_fact', { collection: 'shared', id: 'shared.timezone' });
  if (fact.isError || !String(fact.content ?? '').includes('Europe/Rome')) fail('independent MCP get_fact failed');
  const listed = await mcp.call('list_facts', { collection: 'shared', limit: 5 });
  if (listed.isError || !Array.isArray(listed.facts) || listed.facts.length === 0) fail('independent MCP list_facts failed');
  const proposed = await mcp.call('propose_fact', {
    collection: 'shared', fact_id: 'shared.after.quit', operation: 'put', expected_version: 0,
    content: 'Fictional proposal created by an independent stdio server after the app quit.', source: 'fictional independent verification'
  });
  if (proposed.isError || proposed.status !== 'pending' || !proposed.proposal_id) fail(`independent MCP propose_fact failed: ${JSON.stringify(proposed)}`);
  return { mcp, summary: { tools: toolNames, tools_count: toolNames.length, read_fact: 'shared.timezone', listed_facts: listed.facts.length, proposed_fact_id: proposed.fact_id, proposal_status: proposed.status } };
}

const mountPoint = join(VERIFY_DIR, 'mount');
await mkdir(mountPoint, { recursive: true });
let mounted = false;
let harnessOutput = '';
try {
  runText('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, dmgPath]);
  mounted = true;
  const entries = (await readdir(mountPoint)).filter(name => !name.startsWith('.')).sort();
  if (entries.join('\n') !== ['Applications', 'Memory Studio.app'].sort().join('\n')) fail(`Unexpected DMG entries: ${entries.join(', ')}`);
  const link = join(mountPoint, 'Applications');
  if (!lstatSync(link).isSymbolicLink() || readlinkSync(link) !== '/Applications') fail('DMG Applications drag symlink is invalid.');
  const mountedApp = join(mountPoint, 'Memory Studio.app');
  runText('codesign', ['--verify', '--deep', '--strict', '--verbose=2', mountedApp]);
  if (runText('lipo', ['-archs', join(mountedApp, 'Contents/MacOS/Memory Studio')]).trim() !== arch) fail('Mounted app architecture mismatch.');
  result.checks.dmg_mount = { ok: true, entries, applications_symlink: '/Applications', app_signature_verified: true };

  // Run the real WKWebView harness against the app payload mounted from the DMG.
  const harness = spawnSync(harnessBin, [join(mountedApp, 'Contents/Resources'), harnessDb, downloads], {
    encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe']
  });
  harnessOutput = `${harness.stdout ?? ''}\n${harness.stderr ?? ''}`;
  if (harness.status !== 0) fail(`WKWebView harness failed (${harness.status}): ${harnessOutput.slice(-1500)}`);
  const smokeLine = (harness.stdout ?? '').split('\n').find(line => line.startsWith('SMOKE_OK '));
  if (!smokeLine) fail(`WKWebView harness did not report SMOKE_OK: ${harnessOutput.slice(-1000)}`);
  const smoke = JSON.parse(smokeLine.slice('SMOKE_OK '.length));
  for (const key of ['ok', 'clipboard', 'native_no_done', 'child_alive_before_shutdown', 'child_gone', 'non_persistent_store', 'theme_dark', 'rapid_nav']) {
    if (smoke[key] !== true) fail(`WKWebView harness check failed: ${key}=${smoke[key]}`);
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(smoke.origin)) fail('WKWebView harness origin is not loopback.');
  for (const key of ['json_download', 'markdown_download']) {
    if (!smoke[key] || !existsSync(smoke[key])) fail(`Missing ${key}`);
  }
  if (!smoke.json_download.startsWith(downloads)) fail('Download escaped the test downloads directory.');
  if (!smoke.markdown_download.startsWith(downloads)) fail('Download escaped the test downloads directory.');
  result.harness = smoke;
  result.checks.wkwebview_harness = { ok: true, origin: smoke.origin, clipboard: true, non_persistent: true, theme_dark: true, rapid_nav: true, native_no_done: true, child_alive_before_shutdown: true, child_gone: true,
    downloads: [smoke.json_download, smoke.markdown_download] };

  // Run the native lifecycle harness against the same mounted app payload and a fresh fictional DB copy.
  const lifecycleDb = join(temp, 'fictional-lifecycle.db');
  await copyFile(fixtureDb, lifecycleDb);
  const lifecycleCounts = await expectedCounts(lifecycleDb);
  const lifecycleRun = spawnSync(lifecycleBin, [join(mountedApp, 'Contents/Resources'), lifecycleDb, String(lifecycleCounts.facts), String(lifecycleCounts.pending)], {
    encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe']
  });
  const lifecycleOutput = `${lifecycleRun.stdout ?? ''}\n${lifecycleRun.stderr ?? ''}`;
  if (lifecycleRun.status !== 0) fail(`native lifecycle harness failed (${lifecycleRun.status}): ${lifecycleOutput.slice(-1800)}`);
  const lifecycleLine = (lifecycleRun.stdout ?? '').split('\n').find(line => line.startsWith('LIFECYCLE_OK '));
  if (!lifecycleLine) fail(`native lifecycle harness did not report LIFECYCLE_OK: ${lifecycleOutput.slice(-1200)}`);
  const lifecycle = JSON.parse(lifecycleLine.slice('LIFECYCLE_OK '.length));
  for (const key of ['ok', 'menu_template', 'menu_items', 'menu_actions', 'window_single', 'hide_red', 'hide_cmdw', 'reopen_dock', 'idle_restart', 'notification_opt_in', 'notification_dedupe', 'helper_cleanup']) {
    if (lifecycle[key] !== true) fail(`native lifecycle harness check failed: ${key}=${lifecycle[key]}`);
  }
  if (lifecycle.counts_facts !== lifecycleCounts.facts || lifecycle.counts_pending !== lifecycleCounts.pending) fail('native lifecycle harness counts mismatch.');
  const afterLifecycleCounts = await expectedCounts(lifecycleDb);
  if (afterLifecycleCounts.facts !== lifecycleCounts.facts || afterLifecycleCounts.pending !== lifecycleCounts.pending) fail('native lifecycle harness changed the fictional DB unexpectedly.');
  result.checks.native_lifecycle = { ok: true, ...lifecycle };

  // Assert the real WKWebView POSTs modified the fictional DB correctly (approve + import preview/confirm).
  const dbCheckCode = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    const approved = db.prepare('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').get('local-owner','shared','shared.inbox.new');
    const importedPending = db.prepare("SELECT COUNT(*) AS c FROM memory_proposals WHERE owner_id=? AND status='pending' AND payload_json LIKE '%plum-42%'").get('local-owner').c;
    const importedFacts = db.prepare("SELECT COUNT(*) AS c FROM memory_versions WHERE owner_id=? AND payload_json LIKE '%plum-42%'").get('local-owner').c;
    db.close();
    process.stdout.write(JSON.stringify({ approved: approved?.version ?? null, importedPending, importedFacts }));
  `;
  const dbCheck = JSON.parse(runText(process.execPath, ['--no-warnings', '-e', dbCheckCode, harnessDb]));
  if (dbCheck.approved !== 1) fail('Inbox approve POST was not persisted in the fictional DB.');
  if (dbCheck.importedPending !== 1 || dbCheck.importedFacts !== 0) fail('Import confirmation must create only one pending proposal and no approved fact.');
  result.checks.database_writes = { ok: true, ...dbCheck };
} finally {
  if (mounted) {
    const detached = spawnSync('hdiutil', ['detach', mountPoint], { encoding: 'utf8' });
    if (detached.status !== 0) spawnSync('hdiutil', ['detach', mountPoint, '-force'], { encoding: 'utf8' });
  }
}

// ------------------------------------------------------------------ 3. Actual app lifecycle: quit and parent death (no orphans)
async function launchApp(dbName) {
  const dbPath = join(temp, dbName);
  await copyFile(fixtureDb, dbPath);
  const child = spawn(appExecutable, ['--test-db', dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  child.stdout.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const nodePid = await waitFor(() => {
    if (child.exitCode !== null) fail(`App exited early (${child.exitCode}): ${stderr}`);
    const ps = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
    const pids = (ps.stdout ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
    return pids.length ? pids[0] : null;
  }, 10000, 'bundled Node child process');
  return { app: child, nodePid, dbPath, stderr: () => stderr };
}

// 3a. Graceful application quit (same NSApplication termination path as Cmd+Q), while an independent MCP stdio
// server runs on the same fictional DB. Quit must stop only the app's helper and leave the independent server alive.
const existingApp = spawnSync('pgrep', ['-f', 'Memory Studio.app/Contents/MacOS/Memory Studio'], { encoding: 'utf8' }).stdout.trim();
if (!existingApp) {
  const first = await launchApp('fictional-lifecycle-quit.db');
  const childPid = first.nodePid;
  const independent = startMcpStdio(first.dbPath);
  const initBeforeQuit = await independent.rpc('initialize', { protocolVersion: '2025-06-18' });
  if (!initBeforeQuit?.serverInfo?.name) fail('independent MCP initialize before app quit failed');
  const independentPid = independent.child.pid;
  const quit = spawnSync('osascript', ['-e', 'tell application id "org.shared-memory-mcp.memory-studio" to quit'], { encoding: 'utf8' });
  if (quit.status !== 0) fail(`Could not send quit AppleEvent: ${quit.stderr}`);
  await waitFor(() => first.app.exitCode !== null || first.app.signalCode !== null, 8000, 'app quit');
  await waitFor(() => !alive(childPid), 6000, 'child exit after app quit');
  if (!alive(independentPid)) fail('app quit stopped an independent MCP stdio server on the same DB.');
  const exercised = await exerciseIndependentMcp(first.dbPath, independent);
  const independentStop = await exercised.mcp.stop();
  if (independentStop.exit_code !== 0) fail(`independent MCP stdio server did not exit cleanly: ${JSON.stringify(independentStop)}`);
  const pendingCheckCode = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    const pending = db.prepare("SELECT COUNT(*) AS c FROM memory_proposals WHERE owner_id=? AND status='pending' AND payload_json LIKE '%shared.after.quit%'").get('local-owner').c;
    db.close();
    process.stdout.write(JSON.stringify({ pending }));
  `;
  const pendingCheck = JSON.parse(runText(process.execPath, ['--no-warnings', '-e', pendingCheckCode, first.dbPath]));
  if (pendingCheck.pending !== 1) fail('independent MCP propose_fact was not persisted in the fictional DB.');
  if (/\/open\/[A-Za-z0-9_-]{32,}/.test(first.stderr())) fail(`app leaked a boot token on stdout/stderr: ${first.stderr().slice(-300)}`);
  result.lifecycle.graceful_quit = {
    ok: true, app_pid: first.app.pid, child_pid: childPid, child_exited: true, token_not_logged: true,
    independent_mcp: { ok: true, alive_after_quit: true, pid: independentPid, ...exercised.summary, pending_persisted: true, exit_code: independentStop.exit_code }
  };
} else {
  result.lifecycle.graceful_quit = { skipped: 'another Memory Studio instance is already running' };
}

// 3b. Abrupt parent death: SIGKILL the app process; the child must exit by itself.
const second = await launchApp('fictional-lifecycle-kill.db');
const killPid = second.nodePid;
process.kill(second.app.pid, 'SIGKILL');
await waitFor(() => !alive(killPid), 5000, 'child exit after parent SIGKILL');
if (/\/open\/[A-Za-z0-9_-]{32,}/.test(second.stderr())) fail(`app leaked a boot token on stdout/stderr: ${second.stderr().slice(-300)}`);
result.lifecycle.parent_sigkill = { ok: true, app_pid: second.app.pid, child_pid: killPid, child_exited: true, token_not_logged: true };

await rm(temp, { recursive: true, force: true });
await rm(mountPoint, { recursive: true, force: true });

result.ok = true;
await writeFile(join(VERIFY_DIR, 'report.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));

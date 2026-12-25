#!/usr/bin/env node
/**
 * Build a self-contained Memory Studio.app and DMG for the host macOS architecture.
 *
 * - Uses the official Node.js binary distribution pinned by version and SHA-256 (downloaded on first run into
 *   .artifacts/macos-toolchain, verified, and checked for architecture/system-only dylibs). No Homebrew, no global install.
 * - Copies only an explicit runtime allowlist (code, Studio assets/fonts, licenses) into the bundle. No tests, fixtures,
 *   docs, repository metadata, databases or secrets.
 * - Compiles the SwiftUI + WKWebView wrapper with swiftc, generates the app icon, signs locally ad hoc (no Developer ID,
 *   no notarization), builds a compressed DMG with an Applications drag target under .artifacts/, verifies and mounts it.
 *
 * Usage: node scripts/build-macos-app.mjs
 * Requires macOS with swiftc/swift, iconutil, codesign, hdiutil, lipo, otool and tar available on PATH.
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, readlinkSync, lstatSync, statSync, symlinkSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = join(ROOT, '.artifacts');
const TOOLCHAIN = join(ARTIFACTS, 'macos-toolchain');
const WORK = join(ARTIFACTS, 'macos-build');

export const NODE_VERSION = '22.22.2';
export const NODE_DISTRIBUTIONS = {
  arm64: {
    file: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: 'db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000'
  },
  x64: {
    file: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '12a6abb9c2902cf48a21120da13f87fde1ed1b71a13330712949e8db818708ba'
  }
};

export const RUNTIME_FILES = [
  'bin/shared-memory.mjs',
  'local/anchor-operator.mjs', 'local/trust-anchors.mjs',
  'local/auto-evidence.mjs', 'local/config.mjs', 'local/db.mjs', 'local/external-signer.mjs', 'local/git-ledger.mjs', 'local/import.mjs',
  'local/instructions.mjs', 'local/keys.mjs', 'local/living.mjs',
  'local/markdown.mjs', 'local/ollama.mjs', 'local/review.mjs', 'local/runtime.mjs', 'local/status.mjs',
  'local/stdio.mjs', 'local/sync.mjs', 'local/signing-trace.mjs', 'local/proposal-outcomes.mjs', 'local/in-chat.mjs', 'local/embeddings/child.mjs', 'local/embeddings/command.mjs', 'local/embeddings/install.mjs', 'local/embeddings/manifest.mjs', 'local/embeddings/provider.mjs', 'local/embeddings/resolve.mjs', 'local/signer-session.mjs', 'local/sign-now.mjs', 'local/presence-signer.mjs', 'local/usage.mjs', 'local/witnesses.mjs', 'local/studio-server.mjs', 'local/web-review.mjs', 'local/web-security.mjs',
  'local/studio/actions.mjs', 'local/studio/components.mjs', 'local/studio/errors.mjs', 'local/studio/http.mjs',
  'local/studio/layout.mjs', 'local/studio/read-model.mjs', 'local/studio/router.mjs',
  'local/preview.mjs', 'local/preview-service.mjs', 'local/studio/preview-jobs.mjs', 'local/studio/preview-view.mjs',
  'local/studio/pages/activity.mjs', 'local/studio/pages/context.mjs', 'local/studio/pages/health.mjs',
  'local/studio/pages/inbox.mjs', 'local/studio/pages/index.mjs', 'local/studio/pages/inspector.mjs', 'local/studio/pages/library.mjs',
  'local/studio/pages/overview.mjs', 'local/studio/pages/settings.mjs', 'local/studio/pages/start.mjs', 'local/studio/pages/transfer.mjs', 'local/studio/pages/trust.mjs',
  'local/studio/assets/studio.css', 'local/studio/assets/studio.js',
  'local/studio/assets/fonts/IBMPlexMono-400-latin.woff2',
  'local/studio/assets/fonts/IBMPlexMono-500-latin.woff2',
  'local/studio/assets/fonts/InterTight-400-700-latin.woff2',
  'src/memory/abstention.mjs', 'src/memory/attestation-schema.mjs', 'src/memory/attestation.mjs',
  'src/memory/bitemporal.mjs', 'src/memory/evidence.mjs', 'src/memory/layers.mjs', 'src/memory/sync.mjs',
  'src/memory/changes.mjs', 'src/memory/chunks.mjs', 'src/memory/context.mjs', 'src/memory/indexed-search.mjs',
  'src/memory/indexer.mjs', 'src/memory/ledger.mjs', 'src/memory/lexical-index.mjs', 'src/memory/lexical-schema.mjs',
  'src/memory/lexical.mjs', 'src/memory/living.mjs', 'src/memory/mcp.mjs', 'src/memory/trust.mjs', 'src/memory/recovery/archive.mjs',
  'src/memory/recovery/legacy-migration.mjs', 'src/memory/recovery/restore.mjs', 'src/memory/recovery/verifiable.mjs',
  'src/memory/retention.mjs', 'src/memory/schema.mjs', 'src/memory/search.mjs',
  'src/memory/vectors.mjs', 'src/platform/html.mjs', 'src/platform/http.mjs'
];

export const LICENSE_FILES = [
  'LICENSE', 'NOTICE', 'THIRD_PARTY.md',
  'licenses/InterTight-OFL.txt', 'licenses/IBMPlexMono-OFL.txt',
  'licenses/cloudflare-workers-oauth-provider-MIT.txt'
];

export const SWIFT_SOURCES = [
  'scripts/macos/app/MemoryStudioApp.swift',
  'scripts/macos/app/StudioController.swift',
  'scripts/macos/app/StudioWebView.swift',
  'scripts/macos/app/StudioRootView.swift',
  'scripts/macos/app/StudioWindowManager.swift',
  'scripts/macos/app/StudioMainMenu.swift',
  'scripts/macos/app/StudioMenuBar.swift',
  'scripts/macos/app/StudioNotifications.swift',
  'scripts/macos/app/StudioKeychainSigner.swift',
  'scripts/macos/app/TestDatabase.swift'
];

const sha256File = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', ...options });
const which = command => {
  const result = spawnSync('/usr/bin/which', [command], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
};

async function download(url, destination) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url}`);
  const temporary = `${destination}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
  await copyFile(temporary, destination);
  await rm(temporary, { force: true });
}

function assertInsideArtifacts(path) {
  const normalized = resolve(path);
  if (normalized !== ARTIFACTS && !normalized.startsWith(ARTIFACTS + sep)) {
    throw new Error(`Refusing to write outside .artifacts: ${normalized}`);
  }
}

// Stable releases only, compared numerically component by component (missing
// trailing components are zero). For 0.0.1..0.9.99 retain minor*100+patch;
// thereafter use (1000+major).minor.patch. The first component is positive
// and at most four digits, the other two at most two digits. This disjoint,
// ordered encoding has no collisions, even when trailing zeros are ignored:
// 0.9.0 -> 900, 0.9.4 -> 904, 0.10.0 -> 1000.10.0, 1.0.0 -> 1001.0.0.
// Prereleases and build metadata need an explicit release policy.
export function macosBuildNumber(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('macOS build requires a stable major.minor.patch version without metadata.');
  }
  const [major, minor, patch] = version.split('.').map(Number);
  if (major > 8999 || minor > 99 || patch > 99) {
    throw new Error('macOS build version components exceed supported limits (8999.99.99).');
  }
  if (major === 0 && minor < 10) {
    const number = minor * 100 + patch;
    if (number === 0) throw new Error('macOS build number must be positive.');
    return String(number);
  }
  return `${1000 + major}.${minor}.${patch}`;
}

export function infoPlist(version) {
  const buildNumber = macosBuildNumber(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Memory Studio</string>
  <key>CFBundleExecutable</key><string>Memory Studio</string>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
  <key>CFBundleIdentifier</key><string>org.shared-memory-mcp.memory-studio</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Memory Studio</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${buildNumber}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSHumanReadableCopyright</key><string>Shared Memory MCP contributors. Wrapper Apache-2.0; bundled Node.js under the Node.js license.</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
`;
}

async function listRelativeFiles(directory) {
  const out = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in app bundle: ${relative(directory, path)}`);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out.push(relative(directory, path).split(sep).join('/'));
      else throw new Error(`Unexpected entry in app bundle: ${relative(directory, path)}`);
    }
  }
  await walk(directory);
  return out.sort();
}

export async function build() {
  if (process.platform !== 'darwin') throw new Error('The Memory Studio macOS app can only be built on macOS.');
  const arch = process.arch;
  const distribution = NODE_DISTRIBUTIONS[arch];
  if (!distribution) throw new Error(`Unsupported host architecture: ${arch}. Build on macOS arm64 or x64.`);

  const tools = ['swiftc', 'swift', 'iconutil', 'codesign', 'hdiutil', 'lipo', 'otool', 'tar', 'ditto'];
  for (const tool of tools) {
    if (!which(tool)) throw new Error(`Required macOS build tool not found on PATH: ${tool}. Install Xcode Command Line Tools; nothing is installed automatically.`);
  }

  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  macosBuildNumber(version);
  const appName = 'Memory Studio.app';
  const appPath = join(ARTIFACTS, appName);
  const dmgPath = join(ARTIFACTS, `Memory-Studio-${version}-${arch}.dmg`);
  for (const path of [WORK, appPath, dmgPath, `${dmgPath}.sha256`]) assertInsideArtifacts(path);

  await mkdir(TOOLCHAIN, { recursive: true });
  await mkdir(ARTIFACTS, { recursive: true });
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true, mode: 0o700 });

  // --- Official Node.js distribution: pinned URL + pinned SHA-256, cached under .artifacts only.
  const archivePath = join(TOOLCHAIN, distribution.file);
  if (!existsSync(archivePath)) {
    console.log(`Downloading official Node.js ${distribution.url}`);
    await download(distribution.url, archivePath);
  }
  const archiveHash = await sha256File(archivePath);
  if (archiveHash !== distribution.sha256) {
    throw new Error(`Node.js archive checksum mismatch for ${distribution.file}: got ${archiveHash}, expected ${distribution.sha256}`);
  }

  const extractRoot = join(WORK, 'node-extract');
  await mkdir(extractRoot, { recursive: true });
  const archiveRoot = `node-v${NODE_VERSION}-darwin-${arch}`;
  execFileSync('tar', ['-xzf', archivePath, '-C', extractRoot, `${archiveRoot}/bin/node`, `${archiveRoot}/LICENSE`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const extractedNode = join(extractRoot, archiveRoot, 'bin', 'node');
  const extractedLicense = join(extractRoot, archiveRoot, 'LICENSE');

  const archs = run('lipo', ['-archs', extractedNode]).trim().split(/\s+/);
  if (archs.length !== 1 || archs[0] !== arch) throw new Error(`Node binary architecture mismatch: expected ${arch}, got ${archs.join(', ')}`);
  const otoolOutput = run('otool', ['-L', extractedNode]);
  const dylibs = otoolOutput.split('\n').slice(1).map(line => line.trim().split(' ')[0]).filter(Boolean);
  for (const dylib of dylibs) {
    if (!dylib.startsWith('/System/') && !dylib.startsWith('/usr/lib/')) {
      throw new Error(`Node binary links a non-system library: ${dylib}`);
    }
  }
  const nodeVersion = run(extractedNode, ['--version']).trim();
  if (nodeVersion !== `v${NODE_VERSION}`) throw new Error(`Unexpected bundled Node version: ${nodeVersion}`);
  if (run(extractedNode, ['-p', 'process.arch']).trim() !== arch) throw new Error('Bundled Node reports a different architecture.');
  run(extractedNode, ['--no-warnings', '-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE t(x)'); db.close();"]);
  const nodeBinaryHash = await sha256File(extractedNode);

  // --- Assemble the allowlisted bundle.
  await rm(appPath, { recursive: true, force: true });
  const contents = join(appPath, 'Contents');
  const macosDir = join(contents, 'MacOS');
  const resources = join(contents, 'Resources');
  await mkdir(macosDir, { recursive: true });
  await mkdir(join(resources, 'node', 'bin'), { recursive: true });
  await mkdir(join(resources, 'licenses'), { recursive: true });
  await mkdir(join(resources, 'app'), { recursive: true });

  const expectedFiles = new Set(['Contents/Info.plist', 'Contents/MacOS/Memory Studio', 'Contents/Resources/AppIcon.icns',
    'Contents/Resources/node/bin/node', `Contents/Resources/licenses/Node-v${NODE_VERSION}-LICENSE.txt`]);
  for (const relativePath of RUNTIME_FILES) {
    const source = join(ROOT, relativePath);
    const destination = join(resources, 'app', relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    expectedFiles.add(relative(appPath, destination).split(sep).join('/'));
  }
  const entryDestination = join(resources, 'app', 'scripts/macos/studio-entrypoint.mjs');
  await mkdir(dirname(entryDestination), { recursive: true });
  await copyFile(join(ROOT, 'scripts/macos/studio-entrypoint.mjs'), entryDestination);
  expectedFiles.add(relative(appPath, entryDestination).split(sep).join('/'));
  for (const relativePath of LICENSE_FILES) {
    const destination = join(resources, 'licenses', relativePath.replace(/\//g, '-'));
    await copyFile(join(ROOT, relativePath), destination);
    expectedFiles.add(relative(appPath, destination).split(sep).join('/'));
  }
  const nodeLicenseDestination = join(resources, 'licenses', `Node-v${NODE_VERSION}-LICENSE.txt`);
  await copyFile(extractedLicense, nodeLicenseDestination);
  if (!(await readFile(nodeLicenseDestination, 'utf8')).includes('Node.js is licensed for use as follows')) {
    throw new Error('Bundled Node license file is not the expected Node.js license.');
  }
  const nodeDestination = join(resources, 'node', 'bin', 'node');
  await copyFile(extractedNode, nodeDestination);
  await chmod(nodeDestination, 0o755);
  await chmod(join(resources, 'app', 'bin', 'shared-memory.mjs'), 0o755);
  await writeFile(join(contents, 'Info.plist'), infoPlist(version));

  // --- Icon and SwiftUI/WKWebView executable.
  const iconset = join(WORK, 'AppIcon.iconset');
  await mkdir(iconset, { recursive: true });
  execFileSync('swift', [join(ROOT, 'scripts/macos/app/make-icon.swift'), iconset], { stdio: 'inherit' });
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'AppIcon.icns')], { stdio: 'inherit' });

  const executable = join(macosDir, 'Memory Studio');
  const swiftArgs = [
    '-O', '-swift-version', '5', '-target', `${arch}-apple-macos13.0`,
    '-framework', 'SwiftUI', '-framework', 'WebKit', '-framework', 'AppKit', '-framework', 'UserNotifications', '-framework', 'Security', '-framework', 'LocalAuthentication',
    '-module-name', 'MemoryStudio', '-o', executable,
    ...SWIFT_SOURCES.map(path => join(ROOT, path))
  ];
  execFileSync('swiftc', swiftArgs, { stdio: 'inherit' });
  await chmod(executable, 0o755);

  // --- Bundle allowlist audit: exact file set, no symlinks, no DB/tests/secrets.
  const actualFiles = await listRelativeFiles(appPath);
  const expectedSorted = [...expectedFiles].sort();
  const missing = expectedSorted.filter(file => !actualFiles.includes(file));
  const extra = actualFiles.filter(file => !expectedFiles.has(file));
  if (missing.length || extra.length) {
    throw new Error(`Bundle allowlist mismatch. Missing: ${missing.join(', ') || '-'}; unexpected: ${extra.join(', ') || '-'}`);
  }
  for (const file of actualFiles) {
    if (/(?:^|\/)(?:test|tests|fixtures|evals|docs|node_modules|\.git)(?:\/|$)|\.(?:db|sqlite|sqlite3|token|pem|key|env|log)$|(?:^|\/)\.env/i.test(file)) {
      throw new Error(`Forbidden file in app bundle: ${file}`);
    }
  }
  const appArchs = run('lipo', ['-archs', executable]).trim();
  if (appArchs !== arch) throw new Error(`App executable architecture mismatch: expected ${arch}, got ${appArchs}`);
  const appLinks = run('otool', ['-L', executable]).split('\n').slice(1).map(line => line.trim().split(' ')[0]).filter(Boolean);
  for (const dylib of appLinks) {
    if (!dylib.startsWith('/System/') && !dylib.startsWith('/usr/lib/') && !dylib.startsWith('@rpath/') && !dylib.startsWith('@executable_path/') && !dylib.startsWith('@loader_path/')) {
      throw new Error(`App executable links an unexpected library: ${dylib}`);
    }
  }

  // --- Local ad-hoc signature only (no Developer ID, no notarization). Node keeps its official signature.
  spawnSync('xattr', ['-cr', appPath]);
  execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'pipe' });
  const signatureInfo = spawnSync('codesign', ['-dv', '--verbose=4', appPath], { encoding: 'utf8' });
  const nodeSignatureInfo = spawnSync('codesign', ['-dv', '--verbose=4', nodeDestination], { encoding: 'utf8' });
  if (signatureInfo.status !== 0) throw new Error(`codesign -dv failed: ${signatureInfo.stderr}`);
  const signatureText = `${signatureInfo.stdout}\n${signatureInfo.stderr}`;
  if (!/Signature=adhoc/.test(signatureText)) throw new Error('App signature is not ad-hoc as expected.');
  const nodeSignatureText = `${nodeSignatureInfo.stdout}\n${nodeSignatureInfo.stderr}`;
  const nodeSignedOfficial = /TeamIdentifier=HX7739G8FX/.test(nodeSignatureText);
  if (!nodeSignedOfficial) {
    // Fallback: ad-hoc sign the copied Node binary inside the bundle, then re-sign the app.
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', nodeDestination], { stdio: 'inherit' });
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', appPath], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'pipe' });
  }

  // --- DMG with the app and an Applications drag symlink.
  const stage = join(WORK, 'dmg-root');
  await mkdir(stage, { recursive: true });
  execFileSync('ditto', [appPath, join(stage, appName)], { stdio: 'inherit' });
  symlinkSync('/Applications', join(stage, 'Applications'));
  await rm(dmgPath, { force: true });
  await rm(`${dmgPath}.sha256`, { force: true });
  execFileSync('hdiutil', ['create', '-volname', 'Memory Studio', '-srcfolder', stage, '-ov', '-format', 'UDZO', '-fs', 'HFS+', dmgPath], { stdio: 'inherit' });
  execFileSync('hdiutil', ['verify', dmgPath], { stdio: 'inherit' });
  const dmgHash = await sha256File(dmgPath);
  const dmgBytes = statSync(dmgPath).size;
  await writeFile(`${dmgPath}.sha256`, `${dmgHash}  ${dmgPath.split('/').pop()}\n`);

  // Mount/inspect/detach the DMG to prove the drag target and app payload.
  const mountPoint = join(WORK, 'dmg-mount');
  await mkdir(mountPoint, { recursive: true });
  let mounted = false;
  try {
    execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, dmgPath], { stdio: 'pipe' });
    mounted = true;
    const mountedApp = join(mountPoint, appName);
    const mountedExecutable = join(mountedApp, 'Contents/MacOS/Memory Studio');
    if (!existsSync(mountedExecutable)) throw new Error('Mounted DMG is missing Memory Studio.app executable.');
    const link = join(mountPoint, 'Applications');
    if (!lstatSync(link).isSymbolicLink() || readlinkSync(link) !== '/Applications') {
      throw new Error('Mounted DMG is missing the /Applications drag symlink.');
    }
    const mountedEntries = (await readdir(mountPoint)).filter(name => !name.startsWith('.')).sort();
    if (mountedEntries.join('\n') !== ['Applications', appName].sort().join('\n')) {
      throw new Error(`Unexpected DMG contents: ${mountedEntries.join(', ')}`);
    }
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', mountedApp], { stdio: 'pipe' });
  } finally {
    if (mounted) {
      try { execFileSync('hdiutil', ['detach', mountPoint], { stdio: 'pipe' }); }
      catch { execFileSync('hdiutil', ['detach', mountPoint, '-force'], { stdio: 'pipe' }); }
    }
  }

  const summary = {
    app: appPath,
    dmg: dmgPath,
    arch,
    node_version: NODE_VERSION,
    node_archive_sha256: archiveHash,
    node_binary_sha256: nodeBinaryHash,
    node_links: dylibs,
    app_signature: 'adhoc',
    node_signature: nodeSignedOfficial ? 'official-developer-id' : 'adhoc-in-bundle',
    dmg_bytes: dmgBytes,
    dmg_sha256: dmgHash,
    sha256_file: `${dmgPath}.sha256`,
    bundle_files: actualFiles.length,
    dmg_volume: 'Memory Studio',
    dmg_drag_target: 'Applications -> /Applications'
  };
  await writeFile(join(ARTIFACTS, `Memory-Studio-${version}-${arch}.build.json`), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  build().then(summary => {
    console.log(JSON.stringify(summary, null, 2));
  }).catch(error => {
    console.error(`Build failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}

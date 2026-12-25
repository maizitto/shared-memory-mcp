#!/usr/bin/env node
/** Build the Ubuntu 24.04 amd64 Memory Studio .deb on a native Linux host. */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = join(ROOT, '.artifacts');
const WORK = join(ARTIFACTS, 'linux-build');
const TOOLCHAIN = join(ARTIFACTS, 'linux-toolchain');

export const NODE_VERSION = '22.22.2';
export const NODE_ARCHIVE = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
// From https://nodejs.org/dist/v22.22.2/SHASUMS256.txt
export const NODE_SHA256 = '88fd1ce767091fd8d4a99fdb2356e98c819f93f3b1f8663853a2dee9b438068a';

export const RUNTIME_FILES = [
  'bin/shared-memory.mjs',
  ...[
    'anchor-operator', 'trust-anchors', 'config', 'db', 'external-signer', 'git-ledger',
    'import', 'instructions', 'keys', 'living', 'markdown', 'ollama', 'review', 'runtime',
    'status', 'stdio', 'sync', 'signing-trace', 'proposal-outcomes', 'in-chat', 'signer-session', 'sign-now',
    'presence-signer', 'usage', 'witnesses', 'studio-server', 'web-review', 'web-security',
    'preview', 'preview-service'
  ].map(name => `local/${name}.mjs`),
  ...['actions', 'components', 'errors', 'http', 'layout', 'preview-jobs', 'preview-view', 'read-model', 'router']
    .map(name => `local/studio/${name}.mjs`),
  ...[
    'activity', 'context', 'health', 'inbox', 'index', 'inspector', 'library',
    'overview', 'settings', 'start', 'transfer', 'trust'
  ].map(name => `local/studio/pages/${name}.mjs`),
  'local/studio/assets/studio.css',
  'local/studio/assets/studio.js',
  'local/studio/assets/fonts/IBMPlexMono-400-latin.woff2',
  'local/studio/assets/fonts/IBMPlexMono-500-latin.woff2',
  'local/studio/assets/fonts/InterTight-400-700-latin.woff2',
  ...[
    'abstention', 'attestation-schema', 'attestation', 'bitemporal', 'evidence',
    'layers', 'sync', 'changes', 'chunks', 'context', 'indexed-search', 'indexer',
    'ledger', 'lexical-index', 'lexical-schema', 'lexical', 'living', 'mcp', 'trust',
    'retention', 'schema', 'search', 'vectors'
  ].map(name => `src/memory/${name}.mjs`),
  ...['archive', 'legacy-migration', 'restore', 'verifiable']
    .map(name => `src/memory/recovery/${name}.mjs`),
  'src/platform/html.mjs',
  'src/platform/http.mjs'
];

export const LICENSE_FILES = [
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY.md',
  'licenses/InterTight-OFL.txt',
  'licenses/IBMPlexMono-OFL.txt',
  'licenses/cloudflare-workers-oauth-provider-MIT.txt'
];

const exec = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', ...options });
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');

async function download(url, destination) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Node.js download failed (${response.status}).`);
  await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(destination)
  );
}

function assertLinuxBuildHost() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Build the .deb on Linux amd64; cross-platform builds are unsupported.');
  }
  if (exec('dpkg', ['--print-architecture']).trim() !== 'amd64') {
    throw new Error('dpkg architecture must be amd64.');
  }
  for (const [command, args] of [
    ['pkg-config', ['--exists', 'gtk+-3.0', 'webkit2gtk-4.1']],
    ['dpkg-deb', ['--version']],
    ['cc', ['--version']]
  ]) {
    try {
      exec(command, args);
    } catch {
      throw new Error(`Required build tool/dependency missing: ${command} ${args.join(' ')}`);
    }
  }
}

async function installNode(work) {
  await mkdir(TOOLCHAIN, { recursive: true });
  const archive = join(TOOLCHAIN, NODE_ARCHIVE);
  if (!existsSync(archive)) {
    await download(`https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}`, archive);
  }
  if (await sha256(archive) !== NODE_SHA256) {
    throw new Error(`Official Node.js archive SHA-256 mismatch (${NODE_ARCHIVE}).`);
  }

  const extract = join(work, 'node');
  await mkdir(extract, { recursive: true });
  const root = `node-v${NODE_VERSION}-linux-x64`;
  exec('tar', ['-xJf', archive, '-C', extract, `${root}/bin/node`, `${root}/LICENSE`]);
  const node = join(extract, root, 'bin/node');
  if (exec(node, ['--version']).trim() !== `v${NODE_VERSION}`) {
    throw new Error('Bundled Node.js version check failed.');
  }
  exec(node, [
    '--no-warnings', '-e',
    "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(':memory:').close()"
  ]);
  return { node, license: join(extract, root, 'LICENSE') };
}

async function copyRuntime(app) {
  for (const relativePath of RUNTIME_FILES) {
    const source = join(ROOT, relativePath);
    if (!existsSync(source)) throw new Error(`Missing allowlisted runtime file: ${relativePath}`);
    const destination = join(app, 'runtime', relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }

  // The native C source is a build input only and is deliberately not packaged.
  await copyFile(join(ROOT, 'scripts/linux/launcher.mjs'), join(app, 'launcher.mjs'));
}

async function copyLicenses(stage, nodeLicense) {
  const destination = join(stage, 'usr/share/doc/memory-studio/licenses');
  await mkdir(destination, { recursive: true });
  for (const relativePath of LICENSE_FILES) {
    const source = join(ROOT, relativePath);
    if (!existsSync(source)) throw new Error(`Missing license/notice file: ${relativePath}`);
    const name = relativePath.replaceAll('/', '-');
    await copyFile(source, join(destination, name));
  }
  const nodeText = await readFile(nodeLicense, 'utf8');
  if (!nodeText.includes('Node.js is licensed for use as follows')) {
    throw new Error('Unexpected official Node.js license text.');
  }
  await writeFile(join(destination, `Node-v${NODE_VERSION}-LICENSE.txt`), nodeText);
}

export async function build() {
  assertLinuxBuildHost();
  const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  await mkdir(ARTIFACTS, { recursive: true });
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });

  const stage = join(WORK, 'root');
  const app = join(stage, 'opt/memory-studio');
  const debian = join(stage, 'DEBIAN');
  await mkdir(app, { recursive: true });
  await mkdir(debian, { recursive: true });

  const node = await installNode(WORK);
  await copyRuntime(app);
  await copyFile(node.node, join(app, 'node'));
  await chmod(join(app, 'node'), 0o755);
  await copyLicenses(stage, node.license);

  const iconDir = join(stage, 'usr/share/icons/hicolor/scalable/apps');
  await mkdir(iconDir, { recursive: true });
  await copyFile(join(ROOT, 'scripts/linux/memory-studio.svg'), join(iconDir, 'memory-studio.svg'));
  const desktopDir = join(stage, 'usr/share/applications');
  await mkdir(desktopDir, { recursive: true });
  await writeFile(join(desktopDir, 'memory-studio.desktop'),
    '[Desktop Entry]\nType=Application\nName=Memory Studio\nComment=Local, owner-controlled shared memory\n' +
    'Exec=/opt/memory-studio/memory-studio\nIcon=memory-studio\nTerminal=false\n' +
    'Categories=Office;Utility;\nStartupNotify=true\n');

  // The desktop executable is compiled from source but only the resulting binary is shipped.
  exec('cc', [
    '-O2', '-Wall', '-Wextra', '-o', join(app, 'memory-studio'),
    join(ROOT, 'scripts/linux/studio.c'),
    ...exec('pkg-config', ['--cflags', '--libs', 'gtk+-3.0', 'webkit2gtk-4.1']).trim().split(/\s+/)
  ]);
  await chmod(join(app, 'memory-studio'), 0o755);

  const control = [
    'Package: memory-studio',
    `Version: ${version}`,
    'Section: utils',
    'Priority: optional',
    'Architecture: amd64',
    'Depends: libc6, libgcc-s1, libstdc++6, libatomic1, libgtk-3-0t64, libwebkit2gtk-4.1-0, libglib2.0-0t64',
    'Maintainer: Shared Memory MCP contributors',
    'Description: Local Memory Studio desktop application',
    ' GTK3 and WebKitGTK 4.1 desktop wrapper with bundled Node.js runtime.',
    ''
  ].join('\n');
  await writeFile(join(debian, 'control'), control);

  const deb = join(ARTIFACTS, `memory-studio_${version}_amd64.deb`);
  exec('dpkg-deb', ['--root-owner-group', '--build', stage, deb]);
  const details = exec('dpkg-deb', ['--info', deb]);
  if (!details.includes('libgtk-3-0t64') || !details.includes('libwebkit2gtk-4.1-0')) {
    throw new Error('Built Debian package is missing expected GTK/WebKit dependencies.');
  }
  return {
    deb,
    version,
    arch: 'amd64',
    node_version: NODE_VERSION,
    sha256: await sha256(deb),
    runtime_files: RUNTIME_FILES.length,
    licenses: LICENSE_FILES.length + 1
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  build()
    .then(summary => console.log(JSON.stringify(summary, null, 2)))
    .catch(error => {
      console.error(`Build failed: ${error.message}`);
      process.exit(1);
    });
}

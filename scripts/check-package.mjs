/** Release provenance and offline inspection of the actual npm tarball. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const run = (command, args, options = {}) => execFileSync(command, args, {
  encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  stdio: ['pipe', 'pipe', 'pipe'], ...options
});
const lines = text => text.trimEnd().split('\n').filter(Boolean);
const lexicalSort = values => [...values].sort();
// Force a deterministic locale only for Git subprocess output, so archive-only
// detection does not depend on the operator's language or environment locale.
const runGit = (args, options = {}) => run('git', args, {
  ...options,
  env: { ...process.env, LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C' }
});

// Tracked research and operator guides that deliberately stay out of the npm archive: they cover
// evals, tests or native desktop sources not shipped by npm. Every other tracked doc must be packed.
export const SOURCE_ONLY_DOCS = Object.freeze([
  'docs/advisory-scale.md',
  'docs/answerability-benchmark-protocol.md',
  'docs/answerability-benchmark.md',
  'docs/answerability-engine.md',
  'docs/answerability-soft-ce.md',
  'docs/answerability-structured-ce.md',
  'docs/linux-app.md',
  'docs/macos-presence-test.md'
]);

const RUNTIME_ROOTS = ['bin/', 'local/', 'src/', 'migrations/'];

function trackedRuntimeFiles(root) {
  try {
    const output = runGit(['--no-optional-locks', 'ls-files', '-z', '--', ...RUNTIME_ROOTS], { cwd: root });
    return output.split('\0').filter(Boolean).filter(path => /^(?:bin|local|src|migrations)\//.test(path));
  } catch (error) {
    // Archive-only callers may have no Git executable/metadata; use the explicit inventory snapshot.
    // Only the exact missing-repository diagnostic is accepted; corrupt, unreadable or
    // otherwise failing Git repositories stay fail-closed.
    const noGitBinary = error?.code === 'ENOENT';
    const notRepository = error?.status === 128 && /^fatal: not a git repository\b/im.test(String(error?.stderr ?? ''));
    if (!noGitBinary && !notRepository) throw error;
    return [...RUNTIME_FILES_WITHOUT_GIT];
  }
}

// Static fallback mirrors the tracked runtime inventory for source archives without Git metadata.
const RUNTIME_FILES_WITHOUT_GIT = Object.freeze([
  'bin/shared-memory.mjs',
  'local/anchor-operator.mjs', 'local/auto-evidence.mjs', 'local/config.mjs', 'local/db.mjs', 'local/external-signer.mjs',
  'local/git-ledger.mjs', 'local/import.mjs', 'local/instructions.mjs', 'local/keys.mjs', 'local/living.mjs',
  'local/markdown.mjs', 'local/ollama.mjs', 'local/presence-signer.mjs', 'local/preview-service.mjs', 'local/preview.mjs', 'local/proposal-outcomes.mjs', 'local/in-chat.mjs', 'local/embeddings/child.mjs', 'local/embeddings/command.mjs', 'local/embeddings/install.mjs', 'local/embeddings/manifest.mjs', 'local/embeddings/provider.mjs', 'local/embeddings/resolve.mjs', 'local/recovery-encrypted.mjs',
  'local/review.mjs', 'local/runtime.mjs', 'local/sign-now.mjs', 'local/signed-revocation-import.mjs',
  'local/signer-session.mjs', 'local/signing-trace.mjs', 'local/status.mjs', 'local/stdio.mjs',
  'local/studio-server.mjs', 'local/studio/actions.mjs',
  'local/studio/assets/fonts/IBMPlexMono-400-latin.woff2',
  'local/studio/assets/fonts/IBMPlexMono-500-latin.woff2',
  'local/studio/assets/fonts/InterTight-400-700-latin.woff2',
  'local/studio/assets/studio.css', 'local/studio/assets/studio.js',
  'local/studio/components.mjs', 'local/studio/errors.mjs', 'local/studio/http.mjs', 'local/studio/layout.mjs',
  'local/studio/pages/activity.mjs', 'local/studio/pages/context.mjs', 'local/studio/pages/health.mjs',
  'local/studio/pages/inbox.mjs', 'local/studio/pages/index.mjs', 'local/studio/pages/inspector.mjs',
  'local/studio/pages/library.mjs', 'local/studio/pages/overview.mjs', 'local/studio/pages/settings.mjs',
  'local/studio/pages/start.mjs', 'local/studio/pages/transfer.mjs', 'local/studio/pages/trust.mjs',
  'local/studio/preview-jobs.mjs', 'local/studio/preview-view.mjs', 'local/studio/read-model.mjs', 'local/studio/router.mjs', 'local/sync.mjs', 'local/trust-anchors.mjs',
  'local/usage.mjs', 'local/web-review.mjs', 'local/web-security.mjs', 'local/witnesses.mjs',
  'migrations/0001_bootstrap.sql', 'migrations/0002_oauth.sql',
  'migrations/0003_capacity_attestations.sql',
  'src/auth/app.mjs', 'src/auth/config.mjs', 'src/auth/consent.mjs', 'src/auth/guard.mjs',
  'src/auth/registry.mjs', 'src/auth/schema.mjs',
  'src/memory/abstention.mjs', 'src/memory/attestation-schema.mjs', 'src/memory/attestation.mjs',
  'src/memory/bitemporal.mjs', 'src/memory/changes.mjs', 'src/memory/chunks.mjs', 'src/memory/context.mjs',
  'src/memory/evidence.mjs', 'src/memory/indexed-search.mjs', 'src/memory/indexer.mjs', 'src/memory/layers.mjs',
  'src/memory/ledger.mjs', 'src/memory/lexical-index.mjs', 'src/memory/lexical-schema.mjs',
  'src/memory/lexical.mjs', 'src/memory/living.mjs', 'src/memory/mcp.mjs',
  'src/memory/migrations/0001_lexical_index.sql', 'src/memory/migrations/0001_shared_memory_review.sql',
  'src/memory/migrations/0002_grants_and_purges.sql', 'src/memory/migrations/0003_attestation.sql',
  'src/memory/migrations/0004_capacity.sql', 'src/memory/migrations/0005_key_revocation.sql',
  'src/memory/reconciliation.mjs', 'src/memory/recovery/archive.mjs', 'src/memory/recovery/bundle.mjs',
  'src/memory/recovery/cli.mjs', 'src/memory/recovery/legacy-migration.mjs', 'src/memory/recovery/restore.mjs',
  'src/memory/recovery/sqlite.mjs', 'src/memory/recovery/verifiable.mjs', 'src/memory/retention.mjs',
  'src/memory/review/app.mjs', 'src/memory/review/facade.mjs', 'src/memory/review/identity.mjs',
  'src/memory/review/page.mjs', 'src/memory/review/schema.mjs', 'src/memory/review/sync-route.mjs',
  'src/memory/schema.mjs', 'src/memory/search-runtime.mjs', 'src/memory/search.mjs',
  'src/memory/signed-revocation.mjs', 'src/memory/sync.mjs', 'src/memory/trust.mjs', 'src/memory/vectors.mjs',
  'src/platform/credentials.mjs', 'src/platform/d1.mjs', 'src/platform/github.mjs',
  'src/platform/html.mjs', 'src/platform/http.mjs', 'src/worker.mjs'
]);

const isReadmeDemo = path => /^docs\/flow(?:\.it)?\.gif$/.test(path);

function packageDocs(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const docs = manifest.files.filter(entry => entry === 'docs' || entry.startsWith('docs/'));
  assert.ok(docs.length && docs.every(path => isReadmeDemo(path) || /^docs\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.(?:md|svg|json)$/.test(path) &&
    path.split('/').every(part => !part.startsWith('.'))),
  'Package docs must be explicit public files, not directories or globs.');
  assert.equal(new Set(docs).size, docs.length, 'Duplicate package doc entries.');
  return lexicalSort(docs);
}

export function assertTrackedPackageDocs(root) {
  const declared = packageDocs(root);
  const entries = runGit(['--no-optional-locks', 'ls-files', '--stage', '-z', '--', 'docs'], { cwd: root })
    .split('\0').filter(Boolean);
  const tracked = new Set(entries.map(entry => {
    const match = /^100(?:644|755) [0-9a-f]+ 0\t(.+)$/.exec(entry);
    assert.ok(match, `Expected a tracked regular docs file: ${entry.split('\t').at(-1)}`);
    return match[1];
  }));
  const pending = declared.filter(path => !tracked.has(path));
  assert.deepEqual(pending, [], 'Release checkout must track every declared public guide; an archive-only test is not provenance.');
  const sourceOnly = new Set(SOURCE_ONLY_DOCS);
  assert.deepEqual(declared.filter(path => sourceOnly.has(path)), [], 'A source-only doc must not also be packed.');
  assert.deepEqual(SOURCE_ONLY_DOCS.filter(path => !tracked.has(path)), [], 'Every source-only doc must be tracked.');
  assert.deepEqual(declared, lexicalSort([...tracked].filter(path => !sourceOnly.has(path))), 'The package must match the tracked docs inventory.');
}

function packedFiles(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = prefix + entry.name;
    if (entry.isDirectory()) return packedFiles(join(dir, entry.name), `${path}/`);
    assert.ok(entry.isFile(), `Not a regular archive member: ${path}`);
    return [path];
  });
}

function isPublicPath(path) {
  // The docs/config whitelists are checked separately; reject even nested tests,
  // benchmark/report directories and hidden/private files in broad runtime entries.
  if (/(?:^|\/)(?:\.|tests?(?:\/|$)|evals?(?:\/|$)|fixtures?(?:\/|$)|benchmarks?(?:\/|$)|reports?(?:\/|$)|private(?:\/|$)|backups?(?:\/|$)|node_modules(?:\/|$))/i.test(path) ||
      /\.(?:test|spec)\.[^/]+$/i.test(path)) return false;
  return /^(?:README(?:\.it)?\.md|CHANGELOG\.md|LICENSE|NOTICE|THIRD_PARTY\.md|package\.json|config\/wrangler\.example\.json)$/.test(path) ||
    /^(?:bin|local|migrations|src)\/.+\.(?:mjs|js|css|sql|woff2)$/.test(path) ||
    isReadmeDemo(path) || /^docs\/.+\.(?:md|svg|json)$/.test(path) || /^licenses\/[^/]+\.txt$/.test(path);
}

function runtimeMembers(files) {
  return files.filter(path => RUNTIME_ROOTS.some(prefix => path.startsWith(prefix)));
}

export function assertRuntimePackageInventory(root, files) {
  const expected = expectedRuntimePackageFiles(root);
  assert.deepEqual(runtimeMembers(files), expected,
    'Runtime package members must equal tracked runtime files.');
}

export function expectedRuntimePackageFiles(root) {
  return lexicalSort(trackedRuntimeFiles(root));
}

function slug(heading) {
  return heading.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/<[^>]*>/g, '')
    .toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
}

/** Check the repo's Markdown link forms, including images, reference definitions and Markdown fragments. */
export function checkArchiveLinks(root, files) {
  const docs = new Map(files.filter(path => path.endsWith('.md')).map(path => [
    path, readFileSync(join(root, path), 'utf8').replace(/^ {0,3}(`{3,}|~{3,}).*\r?\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, '')
  ]));
  const anchors = new Map([...docs].map(([path, text]) => {
    const ids = new Set([...text.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)].map(match => match[1]));
    for (const match of text.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$|^(\S[^\r\n]*)\r?\n {0,3}(?:=+|-+)\s*$/gm)) {
      const base = slug(match[1] ?? match[2]);
      if (!base) continue;
      let id = base;
      for (let i = 1; ids.has(id); i++) id = `${base}-${i}`;
      ids.add(id);
    }
    return [path, ids];
  }));
  const broken = new Set();
  let localLinks = 0;
  for (const [path, text] of docs) {
    const links = [
      ...[...text.matchAll(/\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g)].map(match => match[1] ?? match[2]),
      ...[...text.matchAll(/^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:<([^>\n]+)>|(\S+))/gm)].map(match => match[1] ?? match[2]),
      ...[...text.matchAll(/<(?:a|img)\b[^>]*\b(?:href|src)=["']([^"']+)["']/gi)].map(match => match[1])
    ];
    for (const href of links) {
      if (/^(?:https?:|mailto:)/i.test(href)) continue;
      localLinks++;
      const [rawPath, ...parts] = href.split('#');
      try {
        const logical = decodeURIComponent(rawPath.split('?')[0]);
        const fragment = decodeURIComponent(parts.join('#'));
        const destination = logical ? resolve(root, dirname(path), logical) : join(root, path);
        const member = relative(root, destination).split(sep).join('/');
        if (isAbsolute(logical) || /[:\\\0]/.test(logical) || member === '..' || member.startsWith('../') ||
            !existsSync(destination) || (fragment && member.endsWith('.md') && !anchors.get(member)?.has(fragment))) {
          broken.add(`${path} -> ${href}`);
        }
      } catch { broken.add(`${path} -> ${href}`); }
    }
  }
  assert.deepEqual(lexicalSort(broken), [], 'Broken local links in the extracted npm package.');
  return localLinks;
}

function archiveNames(tarball) {
  try {
    const names = lines(run('tar', ['-tzf', tarball]));
    assert.ok(names.length && names.every(path => /^package\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(path) &&
      path.split('/').every(part => !part.startsWith('.'))), 'Unexpected or unsafe archive member name.');
    assert.equal(new Set(names).size, names.length, 'Duplicate archive members.');
    const types = lines(run('tar', ['-tvzf', tarball]));
    assert.ok(types.length === names.length && types.every(row => row.startsWith('-')), 'The npm archive may only contain regular files.');
    return lexicalSort(names);
  } catch {
    throw new Error('Cannot inspect npm archive or unsafe archive members.');
  }
}

/** Compare actual archive bytes and member inventories, not npm's metadata. */
export function comparePackageArchives(first, second) {
  let a, b;
  try {
    a = readFileSync(first);
    b = readFileSync(second);
  } catch {
    throw new Error('Cannot read npm archive.');
  }
  const firstNames = archiveNames(first);
  const secondNames = archiveNames(second);
  assert.ok(firstNames.length === secondNames.length && firstNames.every((name, i) => name === secondNames[i]),
    'npm archive member inventories differ.');
  const sha256 = createHash('sha256').update(a).digest('hex');
  const otherHash = createHash('sha256').update(b).digest('hex');
  assert.ok(a.equals(b), 'npm archive bytes differ.');
  assert.equal(sha256, otherHash, 'npm archive hashes differ.');
  return { sha256, size_bytes: a.length, comparison: 'pass',
    scope: 'two offline packs on the same host; not a universal reproducibility guarantee' };
}

/** Mechanism test only. The release entry point below always requires Git provenance too. */
export function verifyPackageArchive(root, { reproducible = false } = {}) {
  const docs = packageDocs(root);
  const work = mkdtempSync(join(tmpdir(), 'memory-npm-audit-'));
  try {
    const npm = process.env.npm_execpath;
    const pack = index => {
      const destination = join(work, `pack-${index}`);
      mkdirSync(destination, { mode: 0o700 });
      const temp = join(work, `tmp-${index}`);
      mkdirSync(temp, { mode: 0o700 });
      let results;
      try {
        results = JSON.parse(run(npm ? process.execPath : 'npm', [
          ...(npm ? [npm] : []), 'pack', '--offline', '--ignore-scripts', '--json',
          '--cache', join(work, `cache-${index}`), '--pack-destination', destination
        ], { cwd: root, env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp } }));
      } catch {
        throw new Error('Offline npm pack failed.');
      }
      assert.equal(results.length, 1, 'Expected one npm tarball.');
      const [{ filename, files: metadata }] = results;
      assert.match(filename, /^[a-zA-Z0-9._-]+\.tgz$/);
      return { filename, metadata, tarball: join(destination, filename) };
    };
    const { filename, metadata, tarball } = pack(1);
    const reproducibility = reproducible ? comparePackageArchives(tarball, pack(2).tarball) : undefined;
    const names = archiveNames(tarball);
    const extract = join(work, 'extract');
    mkdirSync(extract);
    run('tar', ['-xzf', tarball, '-C', extract]);
    const packageRoot = join(extract, 'package');
    const files = lexicalSort(packedFiles(packageRoot));
    assert.deepEqual(files, lexicalSort(names.map(path => path.slice('package/'.length))));
    assert.deepEqual(files, lexicalSort(metadata.map(({ path }) => path)));
    assert.deepEqual(files.filter(path => !isPublicPath(path)), [], 'Forbidden or unapproved files in npm package.');
    assertRuntimePackageInventory(root, files);
    assert.deepEqual(files.filter(path => path.startsWith('docs/')), docs, 'Packed docs must match the explicit whitelist.');
    const localLinks = checkArchiveLinks(packageRoot, files);
    const home = join(work, 'home');
    const temp = join(work, 'tmp');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(temp, { mode: 0o700 });
    const cli = join(packageRoot, 'bin', 'shared-memory.mjs');
    const options = { cwd: packageRoot, env: {
      HOME: home, USERPROFILE: home, SHARED_MEMORY_HOME: home,
      TMPDIR: temp, TMP: temp, TEMP: temp
    } };
    assert.match(run(process.execPath, [cli, '--help'], options), /keys anchor-status/);
    const selfTestEnv = {
      ...options.env,
      SHARED_MEMORY_DB: join(home, 'self-test-must-not-create.db'),
      SHARED_MEMORY_KEYS_DIR: join(home, 'self-test-keys-must-not-exist'),
      SHARED_MEMORY_KEY_PASSPHRASE: 'fictional-package-self-test-passphrase'
    };
    const selfTestRun = run(process.execPath, [cli, 'self-test', '--json'], { ...options, env: selfTestEnv });
    let selfTest;
    try { selfTest = JSON.parse(selfTestRun); } catch { throw new Error('Extracted CLI self-test did not return JSON.'); }
    assert.equal(selfTest.schema, 'shared-memory-local-self-test-v1');
    assert.equal(selfTest.scope, 'local-runtime-in-memory-fixture');
    assert.equal(selfTest.ok, true);
    assert.equal(selfTest.wrote_files, false);
    assert.equal(selfTest.used_network, false);
    assert.deepEqual(selfTest.does_not_check, ['user_memory_database', 'user_keystore', 'client_connections', 'cloud_deployment']);
    assert.deepEqual(selfTest.checks.map(check => [check.name, check.ok, check.code]), [
      ['node_runtime', true, 'OK'], ['sqlite_in_memory', true, 'OK'], ['local_mcp_init', true, 'OK'],
      ['required_tools', true, 'OK'], ['proposal_smoke', true, 'OK']
    ]);
    assert.doesNotMatch(selfTestRun, /\/Users\/|fictional-package-self-test-passphrase|SHARED_MEMORY_|\n\s+at\s+/);
    for (const forbidden of [home, temp, work, packageRoot]) {
      assert.equal(selfTestRun.includes(forbidden), false, 'Extracted CLI self-test output leaked a path.');
    }
    assert.deepEqual(readdirSync(home), []);
    assert.deepEqual(readdirSync(temp), []);
    assert.equal(existsSync(join(home, 'self-test-must-not-create.db')), false);
    assert.equal(existsSync(join(home, 'self-test-keys-must-not-exist')), false);
    const output = run(process.execPath, [cli, '--db', join(home, 'fictional.db'), 'serve'], {
      ...options, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
    });
    const tools = JSON.parse(output).result.tools.map(tool => tool.name);
    assert.ok(tools.includes('get_fact') && !tools.some(name => name.includes('anchor')), 'Extracted CLI MCP surface differs.');
    // Exercise the extracted package itself (not repository sources) as a loopback Studio session.
    const studioHarness = fileURLToPath(new URL('./check-packaged-studio.mjs', import.meta.url));
    const studioRun = run(process.execPath, [studioHarness, packageRoot], { ...options, timeout: 60_000 });
    let studio;
    try { studio = JSON.parse(studioRun.trim()); } catch { throw new Error('Packaged Studio check did not return JSON.'); }
    assert.equal(studio.ok, true, 'Packaged Studio smoke failed.');
    assert.equal(studio.pages, 4, 'Packaged Studio pages');
    assert.equal(studio.assets, 5, 'Packaged Studio assets');
    assert.equal(studio.inspector_post, true, 'Packaged Inspector lexical POST');
    assert.equal(studio.trust_verify, true, 'Packaged Trust verify POST');
    assert.equal(studio.csrf_denied, true, 'Packaged Studio CSRF refusal');
    assert.equal(studio.unauthorized_denied, true, 'Packaged Studio out-of-grant refusal');
    assert.doesNotMatch(studioRun, /sm_studio_session=|\/open\/[A-Za-z0-9_-]{16,}|name="csrf"/, 'Packaged Studio logs must not contain session/CSRF or boot secrets.');
    return { archive: filename, ...(reproducibility ? { reproducibility } : {}), files: files.length, docs: docs.length, local_links: localLinks, cli_help: 'pass', cli_self_test: 'pass', cli_stdio: 'pass',
      studio_smoke: 'pass', studio_pages: studio.pages, studio_assets: studio.assets, studio_inspector_post: 'pass', studio_trust_verify: 'pass' };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertTrackedPackageDocs(sourceRoot);
  console.log(JSON.stringify(verifyPackageArchive(sourceRoot, { reproducible: true })));
}

/** Release provenance and offline inspection of the actual npm tarball. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

// Tracked research and operator guides that deliberately stay out of the npm archive: they link to
// evals/, tests or macOS sources that are not packed. Every other tracked doc must be packed.
export const SOURCE_ONLY_DOCS = Object.freeze([
  'docs/advisory-scale.md',
  'docs/answerability-benchmark-protocol.md',
  'docs/answerability-benchmark.md',
  'docs/answerability-engine.md',
  'docs/answerability-soft-ce.md',
  'docs/answerability-structured-ce.md',
  'docs/macos-presence-test.md'
]);

function packageDocs(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const docs = manifest.files.filter(entry => entry === 'docs' || entry.startsWith('docs/'));
  assert.ok(docs.length && docs.every(path => /^docs\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.(?:md|svg|json)$/.test(path) &&
    path.split('/').every(part => !part.startsWith('.'))),
  'Package docs must be explicit public files, not directories or globs.');
  assert.equal(new Set(docs).size, docs.length, 'Duplicate package doc entries.');
  return lexicalSort(docs);
}

export function assertTrackedPackageDocs(root) {
  const declared = packageDocs(root);
  const entries = run('git', ['--no-optional-locks', 'ls-files', '--stage', '-z', '--', 'docs'], { cwd: root })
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
    /^docs\/.+\.(?:md|svg|json)$/.test(path) || /^licenses\/[^/]+\.txt$/.test(path);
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

/** Mechanism test only. The release entry point below always requires Git provenance too. */
export function verifyPackageArchive(root) {
  const docs = packageDocs(root);
  const work = mkdtempSync(join(tmpdir(), 'memory-npm-audit-'));
  try {
    const npm = process.env.npm_execpath;
    const results = JSON.parse(run(npm ? process.execPath : 'npm', [
      ...(npm ? [npm] : []), 'pack', '--offline', '--ignore-scripts', '--json', '--cache', join(work, 'cache'),
      '--pack-destination', work
    ], { cwd: root }));
    assert.equal(results.length, 1, 'Expected one npm tarball.');
    const [{ filename, files: metadata }] = results;
    assert.match(filename, /^[a-zA-Z0-9._-]+\.tgz$/);
    const tarball = join(work, filename);
    const names = lines(run('tar', ['-tzf', tarball]));
    assert.ok(names.length && names.every(path => /^package\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(path) &&
      path.split('/').every(part => !part.startsWith('.'))), 'Unexpected or unsafe archive member name.');
    assert.equal(new Set(names).size, names.length, 'Duplicate archive members.');
    const types = lines(run('tar', ['-tvzf', tarball]));
    assert.ok(types.length === names.length && types.every(row => row.startsWith('-')), 'The npm archive may only contain regular files.');
    const extract = join(work, 'extract');
    mkdirSync(extract);
    run('tar', ['-xzf', tarball, '-C', extract]);
    const packageRoot = join(extract, 'package');
    const files = lexicalSort(packedFiles(packageRoot));
    assert.deepEqual(files, lexicalSort(names.map(path => path.slice('package/'.length))));
    assert.deepEqual(files, lexicalSort(metadata.map(({ path }) => path)));
    assert.deepEqual(files.filter(path => !isPublicPath(path)), [], 'Forbidden or unapproved files in npm package.');
    assert.deepEqual(files.filter(path => path.startsWith('docs/')), docs, 'Packed docs must match the explicit whitelist.');
    const localLinks = checkArchiveLinks(packageRoot, files);
    const home = join(work, 'home');
    mkdirSync(home);
    const cli = join(packageRoot, 'bin', 'shared-memory.mjs');
    const options = { cwd: packageRoot, env: { HOME: home, USERPROFILE: home, SHARED_MEMORY_HOME: home } };
    assert.match(run(process.execPath, [cli, '--help'], options), /keys anchor-status/);
    const output = run(process.execPath, [cli, '--db', join(home, 'fictional.db'), 'serve'], {
      ...options, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
    });
    const tools = JSON.parse(output).result.tools.map(tool => tool.name);
    assert.ok(tools.includes('get_fact') && !tools.some(name => name.includes('anchor')), 'Extracted CLI MCP surface differs.');
    return { archive: filename, files: files.length, docs: docs.length, local_links: localLinks, cli_help: 'pass', cli_stdio: 'pass' };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertTrackedPackageDocs(sourceRoot);
  console.log(JSON.stringify(verifyPackageArchive(sourceRoot)));
}

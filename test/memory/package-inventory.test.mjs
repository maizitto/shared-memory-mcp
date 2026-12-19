/** M14: release provenance and the actual offline archive are separate checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRuntimePackageInventory, assertTrackedPackageDocs, checkArchiveLinks, comparePackageArchives, expectedRuntimePackageFiles,
  verifyPackageArchive } from '../../scripts/check-package.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('M14: explicit public docs whitelist equals the tracked release inventory', () => {
  assertTrackedPackageDocs(root);
});

test('runtime archive inventory rejects valid-looking extras and missing intentional files', () => {
  const expected = expectedRuntimePackageFiles(root);
  assertRuntimePackageInventory(root, expected);
  assert.throws(() => assertRuntimePackageInventory(root, [...expected, 'src/memory/extra.mjs']));
  assert.throws(() => assertRuntimePackageInventory(root, expected.filter(path => path !== 'bin/shared-memory.mjs')));
});

function withEnv(overrides, fn) {
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('runtime inventory fallback is locale-independent without Git and still rejects extras or missing files', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'memory-package-nogit-'));
  try {
    const expected = expectedRuntimePackageFiles(root);
    for (const locale of ['it_IT.UTF-8', 'en_US.UTF-8']) {
      withEnv({ LC_ALL: locale, LANG: locale, LC_MESSAGES: locale }, () => {
        const fallback = expectedRuntimePackageFiles(fixture);
        assert.deepEqual(fallback, expected);
        assertRuntimePackageInventory(fixture, fallback);
        assert.throws(() => assertRuntimePackageInventory(fixture, [...fallback, 'src/memory/extra.mjs']));
        assert.throws(() => assertRuntimePackageInventory(fixture, fallback.filter(path => path !== 'bin/shared-memory.mjs')));
      });
    }
    const emptyPath = join(fixture, 'empty-bin');
    mkdirSync(emptyPath);
    withEnv({ PATH: emptyPath }, () => assert.deepEqual(expectedRuntimePackageFiles(fixture), expected));
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test('runtime inventory fallback stays fail-closed on real Git errors', { skip: process.platform === 'win32' }, t => {
  const fixture = mkdtempSync(join(tmpdir(), 'memory-package-giterror-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const bin = join(fixture, 'bin');
  mkdirSync(bin);
  for (const message of [
    "fatal: detected dubious ownership in repository at '/fictional'\n",
    "fatal: unable to read repository metadata\n"
  ]) {
    const fakeGit = join(bin, 'git');
    writeFileSync(fakeGit, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(message.trimEnd())} >&2\nexit 128\n`, { mode: 0o755 });
    chmodSync(fakeGit, 0o755);
    withEnv({ PATH: bin }, () => {
      assert.throws(() => expectedRuntimePackageFiles(fixture), error =>
        error?.status === 128 && String(error?.stderr ?? '').includes(message.trimEnd()));
    });
  }
});

test('M14: actual offline archive has a closed documentation graph, runs the CLI and serves Studio from the extracted package', () => {
  const report = verifyPackageArchive(root);
  assert.ok(report.local_links > 0);
  assert.equal(report.cli_help, 'pass');
  assert.equal(report.cli_self_test, 'pass');
  assert.equal(report.cli_stdio, 'pass');
  assert.equal(report.studio_smoke, 'pass');
  assert.equal(report.studio_pages, 4);
  assert.equal(report.studio_assets, 5);
  assert.equal(report.studio_inspector_post, 'pass');
  assert.equal(report.studio_trust_verify, 'pass');
});

test('archive comparison checks actual bytes, members and missing archives', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-pack-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'package');
  mkdirSync(pkg);
  const first = join(dir, 'first.tgz');
  const same = join(dir, 'same.tgz');
  const changed = join(dir, 'changed.tgz');
  writeFileSync(join(pkg, 'one.txt'), 'fictional one');
  const pack = name => execFileSync('tar', ['-czf', name, '-C', dir, 'package/one.txt']);
  pack(first);
  copyFileSync(first, same);
  const result = comparePackageArchives(first, same);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.ok(result.size_bytes > 0);
  assert.equal(result.comparison, 'pass');
  writeFileSync(join(pkg, 'one.txt'), 'fictional two');
  pack(changed);
  assert.throws(() => comparePackageArchives(first, changed), /bytes differ/);
  writeFileSync(join(pkg, 'two.txt'), 'fictional');
  execFileSync('tar', ['-czf', changed, '-C', dir, 'package/two.txt']);
  assert.throws(() => comparePackageArchives(first, changed), /inventories differ/);
  assert.throws(() => comparePackageArchives(first, join(dir, 'absent.tgz')), /Cannot read npm archive/);
});

test('M14: archive link audit detects missing files, Markdown anchors and escaping paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-pack-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['README.md', 'guide.md'];
  writeFileSync(join(dir, 'guide.md'), '# Fictional guide\n');
  writeFileSync(join(dir, 'README.md'), '[Guide][guide]\n[guide]: guide.md#fictional-guide\n');
  assert.equal(checkArchiveLinks(dir, files), 1);
  writeFileSync(join(dir, 'README.md'), [
    '![Absent](image.svg)', '[Wrong heading](guide.md#missing)', '[Out](../hidden.md)',
    '[Target][notpacked]', '[notpacked]: <not packed.md>', '<img src="diagram.svg">'
  ].join('\n'));
  assert.throws(() => checkArchiveLinks(dir, files), error =>
    ['image.svg', 'guide.md#missing', '../hidden.md', 'not packed.md', 'diagram.svg'].every(href =>
      error.actual.includes(`README.md -> ${href}`)));
});

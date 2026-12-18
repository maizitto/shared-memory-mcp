/** M14: release provenance and the actual offline archive are separate checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTrackedPackageDocs, checkArchiveLinks, verifyPackageArchive } from '../../scripts/check-package.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('M14: explicit public docs whitelist equals the tracked release inventory', () => {
  assertTrackedPackageDocs(root);
});

test('M14: actual offline archive has a closed documentation graph and runs the CLI', () => {
  const report = verifyPackageArchive(root);
  assert.ok(report.local_links > 0);
  assert.equal(report.cli_help, 'pass');
  assert.equal(report.cli_stdio, 'pass');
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

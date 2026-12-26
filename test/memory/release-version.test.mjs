import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { infoPlist, macosBuildNumber } from '../../scripts/build-macos-app.mjs';

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const plistValue = (plist, key) => new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(plist)?.[1];

test('package and lockfile versions match the generated macOS plist', async () => {
  const pkg = await readJson('../../package.json');
  const lock = await readJson('../../package-lock.json');
  assert.equal(lock.name, pkg.name, 'lockfile top-level name');
  assert.equal(lock.packages[''].name, pkg.name, 'lockfile root package name');
  assert.equal(lock.version, pkg.version, 'lockfile top-level version');
  assert.equal(lock.packages[''].version, pkg.version, 'lockfile root package version');
  const plist = infoPlist(pkg.version);
  assert.equal(plistValue(plist, 'CFBundleShortVersionString'), pkg.version);
  assert.equal(plistValue(plist, 'CFBundleVersion'), macosBuildNumber(pkg.version));
});

test('MCP Registry metadata matches the npm manifest', async () => {
  const pkg = await readJson('../../package.json');
  const server = await readJson('../../server.json');
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages.length, 1);
  const [entry] = server.packages;
  assert.equal(entry.identifier, pkg.name);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.registryType, 'npm');
  assert.deepEqual(entry.transport, { type: 'stdio' });
  assert.deepEqual(entry.packageArguments, [{ type: 'positional', value: 'serve', isRequired: true }]);
});

test('macOS release build numbers are unique and increasing across component boundaries', () => {
  const cases = [['0.0.1', '1'], ['0.9.0', '900'], ['0.9.4', '904'], ['0.9.99', '999'],
    ['0.10.0', '1000.10.0'], ['0.10.1', '1000.10.1'], ['0.99.99', '1000.99.99'],
    ['1.0.0', '1001.0.0'], ['1.0.1', '1001.0.1'], ['1.1.0', '1001.1.0'], ['1.2.0', '1001.2.0'], ['1.3.0', '1001.3.0'], ['1.4.0', '1001.4.0'], ['1.5.0', '1001.5.0'], ['1.5.1', '1001.5.1'],
    ['8999.99.99', '9999.99.99']];
  const components = value => {
    const parts = value.split('.').map(Number);
    while (parts.length < 3) parts.push(0);
    return parts;
  };
  const compare = (a, b) => {
    const aa = components(a), bb = components(b);
    for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
    return 0;
  };
  let previous = '0';
  for (const [version, expected] of cases) {
    assert.equal(macosBuildNumber(version), expected);
    assert.equal(plistValue(infoPlist(version), 'CFBundleVersion'), expected);
    assert.equal(plistValue(infoPlist(version), 'CFBundleShortVersionString'), version);
    assert.match(expected, /^[1-9]\d{0,3}(?:\.(?:0|[1-9]\d?)){0,2}$/);
    assert.ok(compare(expected, previous) > 0, `${expected} must follow ${previous}`);
    previous = expected;
  }
  assert.equal(compare('1001.0.0', '1001'), 0, 'comparison ignores trailing zero components');
  // Exhaust the first three major versions, including every minor/patch
  // boundary and the transition from the legacy single-component encoding.
  previous = '0';
  for (let major = 0; major <= 2; major++) {
    for (let minor = 0; minor <= 99; minor++) {
      for (let patch = 0; patch <= 99; patch++) {
        if (major === 0 && minor === 0 && patch === 0) continue;
        const build = macosBuildNumber(`${major}.${minor}.${patch}`);
        assert.match(build, /^[1-9]\d{0,3}(?:\.(?:0|[1-9]\d?)){0,2}$/);
        assert.ok(compare(build, previous) > 0, `${build} must follow ${previous}`);
        previous = build;
      }
    }
  }
  for (const version of ['0.0.0', '0.9.100', '0.100.0', '9000.0.0', '0.9.0-rc.1',
    '0.9.0+build.1', '00.9.0', '0.09.0', '0.9', 'v0.9.0', '', null]) {
    assert.throws(() => infoPlist(version), /macOS build/);
  }
});

test('macOS artifact verifier checks the expected build number', async () => {
  const text = await readFile(new URL('../../scripts/macos/verify-studio-app.mjs', import.meta.url), 'utf8');
  assert.match(text, /info\.CFBundleVersion\s*!==\s*macosBuildNumber\(VERSION\)/);
});

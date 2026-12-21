// Operator-only development build. Keep the team, profiles and generated
// Xcode project outside the repository. No archive or distribution action.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const identifier = 'org.shared-memory-mcp.studio.presence-rehearsal';
const product = 'MemoryStudioRehearsal';

export function buildDevelopment(dir, sources, team) {
  assert.match(team ?? '', /^[A-Z0-9]{10}$/, 'Set SMM_REHEARSAL_TEAM to the approved Apple Development team');
  const src = join(dir, 'Sources');
  mkdirSync(src);
  for (const file of sources) copyFileSync(file, join(src, file.split('/').at(-1)));
  const group = `$(AppIdentifierPrefix)${identifier}`;
  const spec = {
    name: product,
    targets: {
      [product]: {
        type: 'application', platform: 'macOS', deploymentTarget: '13.0', sources: ['Sources'],
        entitlements: { path: 'Rehearsal.entitlements', properties: { 'keychain-access-groups': [group] } },
        settings: { base: {
          PRODUCT_BUNDLE_IDENTIFIER: identifier, DEVELOPMENT_TEAM: team, CODE_SIGN_STYLE: 'Automatic',
          CODE_SIGN_IDENTITY: 'Apple Development', CODE_SIGN_ENTITLEMENTS: 'Rehearsal.entitlements',
          GENERATE_INFOPLIST_FILE: 'YES', ENABLE_HARDENED_RUNTIME: 'YES', SWIFT_VERSION: '5.0',
          SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'SE_REHEARSAL', ONLY_ACTIVE_ARCH: 'YES',
          INFOPLIST_KEY_LSUIElement: 'YES', MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1'
        } }
      }
    }
  };
  writeFileSync(join(dir, 'project.json'), JSON.stringify(spec), { flag: 'wx' });
  const run = (bin, args, input) => execFileSync(bin, args, {
    cwd: dir, input, encoding: 'utf8', stdio: 'pipe', maxBuffer: 8 * 1024 * 1024, timeout: 180000
  });
  try {
    run('xcodegen', ['generate', '--spec', 'project.json']);
    run('/usr/bin/xcodebuild', ['-project', `${product}.xcodeproj`, '-scheme', product,
      '-configuration', 'Release', '-destination', 'platform=macOS,arch=arm64',
      '-derivedDataPath', join(dir, 'Derived'), '-allowProvisioningUpdates', '-quiet', 'build']);
  } catch (error) {
    const lines = `${error.stdout}\n${error.stderr}`.split('\n').filter(l => /error:|failed|provisioning profile|no accounts/i.test(l));
    console.error(lines.slice(0, 6).join('\n').replace(/[\w.+-]+@[\w.-]+/g, '[account]'));
    throw new Error('XCODE_BUILD_FAILED');
  }
  const app = join(dir, 'Derived', 'Build', 'Products', 'Release', `${product}.app`);
  const requirement = `identifier "${identifier}" and anchor apple generic and certificate leaf[subject.OU] = "${team}"`;
  run('/usr/bin/codesign', ['--verify', '--strict', '-R', `=${requirement}`, app]);
  // Request a raw plist rather than codesign's human-readable [Dict] dump.
  const entitlements = run('/usr/bin/codesign', ['-d', '--entitlements', ':-', app]);
  const e = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], entitlements));
  assert.equal(e['com.apple.developer.team-identifier'], team);
  assert.equal(e['com.apple.application-identifier'], `${team}.${identifier}`);
  assert.deepEqual(e['keychain-access-groups'], [`${team}.${identifier}`]);
  const profile = run('/usr/bin/security', ['cms', '-D', '-i', join(app, 'Contents', 'embedded.provisionprofile')]);
  const allowed = JSON.parse(run('/usr/bin/plutil', ['-extract', 'Entitlements', 'json', '-o', '-', '-'], profile));
  assert.ok(allowed['keychain-access-groups'].some(g => g === `${team}.*` || g === `${team}.${identifier}`));
  return { command: join(app, 'Contents', 'MacOS', product), requirement };
}

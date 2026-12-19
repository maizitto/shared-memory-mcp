#!/usr/bin/env node
/**
 * Post-extraction check for the local npm tarball: imports Studio only from the extracted package directory,
 * starts the real loopback server on a fictional temporary SQLite file, exercises the requested pages/assets
 * and CSRF-protected POSTs, then always shuts down and removes its temporary directory. No install, no external
 * client, no network beyond loopback, no personal configuration or keystore access.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, chmod, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const packageRoot = process.argv[2];
assert.ok(packageRoot, 'usage: check-packaged-studio.mjs <extracted-package-root>');
const load = relativePath => import(pathToFileURL(join(packageRoot, relativePath)).href);
const { openLocalDb } = await load('local/db.mjs');
const { startStudioServer } = await load('local/studio-server.mjs');
const { saveFactDirect } = await load('local/studio/actions.mjs');
const { ownerPrincipal } = await load('local/runtime.mjs');

const dir = await mkdtemp(join(tmpdir(), 'packaged-studio-'));
let db = null, server = null;
try {
  const keysDir = join(dir, 'keys');
  await mkdir(keysDir, { mode: 0o700 });
  await chmod(keysDir, 0o700);
  const dbPath = join(dir, 'fictional memory.db');
  db = await openLocalDb(dbPath);
  const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
  await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'packaged.fact', content: 'Packaged fictional compatibility fact.', expected_version: 0, source: 'fictional packaged smoke' });
  await saveFactDirect(db, owner, { collection: 'aurora', fact_id: 'packaged.aurora', content: 'Packaged aurora fact outside grant.', expected_version: 0, source: 'fictional packaged smoke' });
  server = await startStudioServer(db, {
    dbPath, keysDir, openBrowser: false, log: () => {}, handleSigint: false, idleMs: 120000,
    explicitCollections: ['shared'], collections: ['shared']
  });
  const origin = server.origin;
  const boot = await fetch(server.openUrl, { redirect: 'manual' });
  assert.equal(boot.status, 303, 'boot link redirects once');
  const cookie = boot.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^sm_studio_session=/);
  const unauth = await fetch(`${origin}/`, { redirect: 'manual' });
  assert.equal(unauth.status, 403, 'unauthenticated request refused');
  const bootAgain = await fetch(server.openUrl, { redirect: 'manual' });
  assert.equal(bootAgain.status, 403, 'boot link is single-use');
  const get = path => fetch(`${origin}${path}`, { headers: { cookie }, redirect: 'manual' });
  const post = (path, fields = {}, csrf = server.app.csrf) => fetch(`${origin}${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', 'cache-control': 'no-store' },
    body: new URLSearchParams({ csrf, ...fields }).toString()
  });

  // Pages: Start, Overview, Inspector, Trust.
  const pages = [
    ['/start', ['Getting started', 'Read-only guide', 'Getting started']],
    ['/', ['Needs attention', 'Recent current facts', 'Ledger integrity', 'Trust signals']],
    ['/inspector', ['Memory Inspector', 'Read-only.']],
    ['/trust', ['Trust Center', 'Effective attestation mode', 'Anchors: not checked']]
  ];
  for (const [path, needles] of pages) {
    const response = await get(path);
    assert.equal(response.status, 200, `${path} status`);
    assert.equal(response.headers.get('cache-control'), 'no-store', `${path} no-store`);
    const html = await response.text();
    for (const needle of needles) assert.ok(html.includes(needle), `${path} includes ${needle}`);
  }
  const overviewHtml = await (await get('/')).text();
  for (const href of ['/start', '/inspector', '/trust']) assert.ok(overviewHtml.includes(`href="${href}"`), `Overview links ${href}`);

  // Assets: CSS, module script and self-hosted fonts.
  const assets = [
    ['/assets/studio.css', 'text/css; charset=utf-8', '--paper'],
    ['/assets/studio.js', 'text/javascript; charset=utf-8', 'NAV_KEYS'],
    ['/assets/fonts/InterTight-400-700-latin.woff2', 'font/woff2', null],
    ['/assets/fonts/IBMPlexMono-400-latin.woff2', 'font/woff2', null],
    ['/assets/fonts/IBMPlexMono-500-latin.woff2', 'font/woff2', null]
  ];
  for (const [path, type, needle] of assets) {
    const response = await get(path);
    assert.equal(response.status, 200, `${path} status`);
    assert.equal(response.headers.get('content-type'), type, `${path} type`);
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600', `${path} cache`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 100, `${path} non-empty`);
    if (needle) assert.ok(bytes.toString('utf8').includes(needle), `${path} marker`);
    if (path.endsWith('.woff2')) assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${path} woff2 magic`);
  }

  // Inspector lexical POST: CSRF protected, authorized result/context, out-of-grant refused.
  const badInspector = await post('/inspector', { collection: 'shared', q: 'packaged fictional', mode: 'lexical', budget: '2000' }, 'wrong-csrf');
  assert.equal(badInspector.status, 403, 'Inspector POST refuses bad CSRF');
  const inspector = await post('/inspector', { collection: 'shared', q: 'packaged fictional', mode: 'lexical', budget: '2000' });
  assert.equal(inspector.status, 200, 'Inspector lexical POST');
  assert.equal(inspector.headers.get('cache-control'), 'no-store');
  const inspectorHtml = await inspector.text();
  assert.ok(inspectorHtml.includes('Search result'), 'Inspector search result');
  assert.ok(inspectorHtml.includes('packaged.fact'), 'Inspector returns packaged fact');
  assert.ok(inspectorHtml.includes('Packaged fictional compatibility fact.'), 'Inspector content');
  assert.ok(inspectorHtml.includes('inspector-context'), 'Inspector context section');
  assert.equal(inspectorHtml.includes('packaged.aurora'), false, 'Inspector hides out-of-grant fact');
  const deniedInspector = await post('/inspector', { collection: 'aurora', q: 'packaged', mode: 'lexical', budget: '2000' });
  assert.equal(deniedInspector.status, 403, 'Inspector refuses out-of-grant collection');

  // Trust explicit verification POST: CSRF protected, read-only, no-store.
  const badTrust = await post('/trust/verify', {}, 'wrong-csrf');
  assert.equal(badTrust.status, 403, 'Trust verify refuses bad CSRF');
  const trustVerify = await post('/trust/verify', {});
  assert.equal(trustVerify.status, 200, 'Trust verify POST');
  assert.equal(trustVerify.headers.get('cache-control'), 'no-store');
  const trustHtml = await trustVerify.text();
  assert.ok(trustHtml.includes('completed on this request'), 'Trust verify ran');
  assert.ok(trustHtml.includes('Trust posture'), 'Trust shows overall posture');
  assert.ok(trustHtml.includes('Chain status'), 'Trust shows chain outcome');
  assert.ok(trustHtml.includes('UNSIGNED_RECEIPT'), 'Trust reports unsigned fixture receipts');
  assert.ok(trustHtml.includes('D1 backup commands: source checkout only.'), 'Trust labels D1 backup commands as checkout-only');
  assert.ok(trustHtml.includes('The npm package does not include the D1 backup script.'), 'Trust explains the archive boundary');
  assert.ok(trustHtml.includes('npm run backup -- snapshot'), 'checkout command is still documented');
  await assert.rejects(() => stat(join(packageRoot, 'scripts', 'backup.mjs')), { code: 'ENOENT' });

  console.log(JSON.stringify({ ok: true, pages: 4, assets: 5, inspector_post: true, trust_verify: true, csrf_denied: true, unauthorized_denied: true }));
} finally {
  try { await server?.close?.(); } catch { /* best effort shutdown */ }
  try { db?.close?.(); } catch { /* best effort close */ }
  await rm(dir, { recursive: true, force: true });
}

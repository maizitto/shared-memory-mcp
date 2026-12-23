/** Memory Studio server: boot link, session, Host/Origin/CSRF, limits, CSP, assets, routing, lifecycle. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createStudioApp, startStudioServer } from '../../local/studio-server.mjs';
import { studioCsp } from '../../local/web-security.mjs';
import { noticeUrl, noticeFrom, validReturnTo } from '../../local/studio/layout.mjs';
import { createRouter } from '../../local/studio/router.mjs';

const ORIGIN = 'http://127.0.0.1:43210';
let dir, db, app;

/** A throwaway page module: enough routes to exercise the server without the real sections. */
const probe = {
  nav: { id: 'probe', label: 'Probe', href: '/probe', order: 99 },
  mount(router, deps) {
    router.get('/', async ({ url }) => deps.render({ title: 'Overview', section: 'overview', index: '(01) Overview', heading: 'Memory Studio', body: '<p>hello</p>', notice: noticeFrom(url.searchParams, deps.language) }));
    router.get('/boom', async () => { throw new Error('secret SQL /home/someone/file.db'); });
    router.get('/thing/:id', async ({ params }) => deps.render({ title: 'Thing', index: '(x)', heading: 'Thing', body: `<p>${deps.http.esc(params.id)}</p>` }));
    router.post('/echo', async ({ form }) => new Response(`got:${form.get('value')}`, { status: 200 }));
    router.post('/settings/import', async ({ form }) => new Response(`len:${form.get('text').length}`, { status: 200 }));
    router.post('/bad', async () => { throw new deps.errors.StudioError('VERSION_CONFLICT'); });
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'studio-server-'));
  db = await openLocalDb(join(dir, 'memory.db'));
  app = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared'], mountPages: [probe], maxFormBytes: 2000, maxImportBytes: 6000 });
});
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const req = (path, init = {}) => app(new Request(ORIGIN + path, init));
async function session() {
  const res = await req(`/open/${app.bootToken}`);
  assert.equal(res.status, 303);
  return res.headers.get('set-cookie').split(';')[0];
}
const post = (path, cookie, fields, extra = {}) => req(path, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...extra.headers }, body: new URLSearchParams({ csrf: app.csrf, ...fields }).toString() });
const writes = async () => JSON.stringify((await db.prepare('SELECT * FROM memory_facts').all()).results) + JSON.stringify((await db.prepare('SELECT * FROM memory_proposals').all()).results);

test('boot link is single-use and sets an HttpOnly SameSite=Strict session cookie', async () => {
  assert.equal((await req('/')).status, 403);
  const open = await req(`/open/${app.bootToken}`);
  assert.equal(open.status, 303);
  assert.equal(open.headers.get('location'), '/');
  assert.match(open.headers.get('set-cookie'), /^sm_studio_session=[A-Za-z0-9_-]{32}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal(open.headers.get('cache-control'), 'no-store');
  const again = await req(`/open/${app.bootToken}`);
  assert.equal(again.status, 403);
  assert.equal((await req('/open/not-a-token')).status, 403);
  assert.equal((await req('/open/')).status, 403);
  const [a, b] = [await (await req(`/open/${app.bootToken}`)).text(), await (await req('/open/zzz')).text()];
  assert.equal(a, b, 'a used token and an unknown token are indistinguishable');
});

test('every route needs the session cookie and a matching Host', async () => {
  const cookie = await session();
  for (const path of ['/', '/assets/studio.css', '/thing/1', '/nothing']) {
    assert.equal((await req(path)).status, 403, path);
    assert.equal((await req(path, { headers: { cookie: 'sm_studio_session=forged' } })).status, 403, path);
  }
  assert.equal((await req('/', { headers: { cookie } })).status, 200);
  const denied = await req('/', { headers: { cookie, host: 'evil.example' } });
  assert.equal(denied.status, 403);
  assert.equal((await req('/', { headers: { cookie, host: 'localhost:43210' } })).status, 403);
  assert.equal((await req('/', { headers: { cookie, host: '127.0.0.1:43210' } })).status, 200);
  const unauth = await req('/');
  assert.equal(unauth.headers.get('cache-control'), 'no-store');
  assert.match(await unauth.text(), /one-time link printed in your terminal/);
});

test('POST needs Origin, CSRF, urlencoded content and a bounded body, before any effect', async () => {
  const cookie = await session();
  const ok = await post('/echo', cookie, { value: 'v' });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'got:v');
  assert.equal((await req('/echo', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${app.csrf}` })).status, 403, 'no Origin');
  assert.equal((await req('/echo', { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${app.csrf}` })).status, 403, 'foreign Origin');
  assert.equal((await post('/echo', cookie, { csrf: 'wrong', value: 'v' })).status, 403, 'wrong CSRF');
  assert.equal((await req('/echo', { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: 'value=v' })).status, 403, 'no CSRF');
  assert.equal((await req('/echo', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${app.csrf}` })).status, 403, 'no session');
  for (const type of ['application/json', 'text/plain', 'multipart/form-data; boundary=x', '']) {
    assert.equal((await req('/echo', { method: 'POST', headers: { cookie, origin: ORIGIN, ...(type && { 'content-type': type }) }, body: `csrf=${app.csrf}&value=v` })).status, 415, type);
  }
  assert.equal((await req('/echo', { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body: `csrf=${app.csrf}&value=v` })).status, 200);
  const big = await post('/echo', cookie, { value: 'x'.repeat(3000) });
  assert.equal(big.status, 413);
  assert.equal((await post('/settings/import', cookie, { text: 'y'.repeat(5000) })).status, 200, 'import routes allow the larger body');
  assert.equal((await post('/settings/import', cookie, { text: 'y'.repeat(7000) })).status, 413);
});

test('wrong methods are 405 with Allow; unknown, restore, cloud and api paths are 404', async () => {
  const cookie = await session();
  const get = await req('/echo', { headers: { cookie } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await req('/', { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${app.csrf}` })).status, 405);
  assert.equal((await req('/close', { headers: { cookie } })).status, 405);
  assert.equal((await req('/', { method: 'DELETE', headers: { cookie } })).status, 405);
  assert.equal((await req('/', { method: 'HEAD', headers: { cookie } })).status, 405);
  for (const path of ['/restore', '/restore/confirm', '/cloud', '/cloud/login', '/api', '/api/facts', '/review', '/approve', '/nothing', '/thing', '/thing/a/b', '/thing//x', '/thing/%2e%2e%2fx', '/thing/%ZZ']) {
    assert.equal((await req(path, { headers: { cookie } })).status, 404, path);
  }
  for (const method of ['POST']) for (const path of ['/restore', '/cloud', '/api/x']) assert.equal((await post(path, cookie, {})).status, 404, path);
  assert.equal((await req('/thing/a%20b', { headers: { cookie } })).status, 200);
});

test('assets are whitelisted, typed, protected and never traversable', async () => {
  const cookie = await session();
  const css = await req('/assets/studio.css', { headers: { cookie } });
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(await css.text(), /--accent: #ff7300/);
  const js = await req('/assets/studio.js', { headers: { cookie } });
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const font = await req('/assets/fonts/InterTight-400-700-latin.woff2', { headers: { cookie } });
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
  assert.equal(css.headers.get('content-security-policy'), studioCsp());
  assert.equal(css.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(js.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(font.headers.get('cache-control'), 'private, max-age=3600');
  for (const path of ['/assets/', '/assets', '/assets/fonts/', '/assets/fonts', '/assets/studio.css.map', '/assets/../studio.css', '/assets/%2e%2e/studio.js', '/assets/fonts/..%2fstudio.css',
    '/assets/fonts/../../../../package.json', '/assets//studio.css', '/assets/fonts/missing.woff2', '/assets/studio.js/', '/assets/FONTS/x.woff2', '/assets/fonts/InterTight-400-700-latin.woff2.map']) {
    assert.equal((await req(path, { headers: { cookie } })).status, 404, path);
  }
  assert.equal((await req('/assets/studio.css', { method: 'POST', headers: { cookie } })).status, 405);
});

test('pages carry landmarks, skip link, ten-item navigation, CSRF form and all security headers', async () => {
  const cookie = await session();
  const res = await req('/', { headers: { cookie } });
  const html = await res.text();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<a class="skip-link" href="#main">/);
  assert.match(html, /<nav class="site-nav" aria-label="Main">/);
  assert.match(html, /<main id="main"/);
  assert.match(html, /<footer class="site-footer">/);
  assert.match(html, /<h1>Memory Studio<\/h1>/);
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<meta name="referrer" content="same-origin">/, 'no-referrer makes browsers send Origin: null on form POSTs');
  assert.doesNotMatch(html, /no-referrer/);
  for (const label of ['Start', 'Overview', 'Library', 'Inbox', 'Health', 'Activity', 'Context', 'Inspector', 'Trust Center', 'Settings']) assert.match(html, new RegExp(`<a href="[^"]*"[^>]*>${label}</a>`));
  assert.equal([...html.matchAll(/<li><a href=/g)].length, 10);
  assert.match(html, /aria-current="page">Overview/);
  assert.match(html, new RegExp(`<form method="post" action="/close"><input type="hidden" name="csrf" value="${app.csrf}">`));
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)|\sstyle=|\son[a-z]+=|<style|javascript:|https?:\/\//);
  const h = res.headers;
  assert.equal(h.get('content-security-policy'), studioCsp());
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('x-frame-options'), 'DENY');
  assert.equal(h.get('referrer-policy'), 'same-origin');
  assert.equal(h.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(h.get('cache-control'), 'no-store');
  assert.equal(h.get('content-type'), 'text/html; charset=utf-8');
  const csp = h.get('content-security-policy');
  for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'"]) assert.ok(csp.includes(part));
  assert.doesNotMatch(csp, /unsafe-|https?:|\*/);
  assert.match(html, /<dialog id="shortcut-help"/);
});

test('native wrapper removes Done only there; browser Studio keeps it', async () => {
  const nativeApp = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared'], mountPages: [probe], nativeWrapper: true });
  const open = await nativeApp(new Request(`${ORIGIN}/open/${nativeApp.bootToken}`));
  assert.equal(open.status, 303);
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const home = await nativeApp(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(html, /Memory Studio/);
  assert.doesNotMatch(html, /Done \(close server\)/);
  assert.doesNotMatch(html, /action="\/close"/);
  const errorResponse = await nativeApp(new Request(`${ORIGIN}/restore`, { headers: { cookie } }));
  assert.equal(errorResponse.status, 404);
  assert.doesNotMatch(await errorResponse.text(), /Done \(close server\)|action="\/close"/);
  const browserHtml = await (await req('/', { headers: { cookie: await session() } })).text();
  assert.match(browserHtml, /Done \(close server\)/);
  assert.match(browserHtml, new RegExp(`<form method="post" action="/close"><input type="hidden" name="csrf" value="${app.csrf}">`));
});

test('theme selector is labelled and a valid theme cookie is rendered before paint', async () => {
  const cookie = await session();
  const system = await (await req('/', { headers: { cookie } })).text();
  assert.match(system, /<html lang="en">/);
  assert.match(system, /<label class="visually-hidden" for="theme-select">Theme<\/label>/);
  for (const value of ['System', 'Light', 'Dark']) assert.match(system, new RegExp(`<option value="${value.toLowerCase()}"[^>]*>${value}</option>`));
  assert.match(system, /<option value="system" selected>System<\/option>/);
  for (const [value, label] of [['dark', 'Dark'], ['light', 'Light']]) {
    const html = await (await req('/', { headers: { cookie: `${cookie}; sm_studio_theme=${value}` } })).text();
    assert.match(html, new RegExp(`<html lang="en" data-theme="${value}">`));
    assert.match(html, new RegExp(`<option value="${value}" selected>${label}<\/option>`));
    const errorHtml = await (await req('/restore', { headers: { cookie: `${cookie}; sm_studio_theme=${value}` } })).text();
    assert.match(errorHtml, new RegExp(`<html lang="en" data-theme="${value}">`));
  }
  const invalid = await (await req('/', { headers: { cookie: `${cookie}; sm_studio_theme=neon` } })).text();
  assert.match(invalid, /<html lang="en">/);
  assert.doesNotMatch(invalid, /data-theme="neon"/);
  const html = await (await req('/', { headers: { cookie } })).text();
  for (const font of ['InterTight-400-700-latin.woff2', 'IBMPlexMono-400-latin.woff2', 'IBMPlexMono-500-latin.woff2']) {
    assert.match(html, new RegExp(`<link rel="preload" href="/assets/fonts/${font}" as="font" type="font/woff2" crossorigin>`));
  }
});

test('untrusted values are escaped and errors show a generic message without internals', async () => {
  const cookie = await session();
  const xss = await (await req('/thing/' + encodeURIComponent('<img src=x onerror=alert(1)>"\''), { headers: { cookie } })).text();
  assert.doesNotMatch(xss, /<img src=x/);
  assert.match(xss, /&#60;img src=x onerror=alert\(1\)&#62;&#34;&#39;/);
  const boom = await req('/boom', { headers: { cookie } });
  assert.equal(boom.status, 500);
  const text = await boom.text();
  assert.doesNotMatch(text, /secret|SQL|home|file\.db|at \w/);
  assert.match(text, /did not finish/);
  const conflict = await post('/bad', cookie, {});
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /fact changed/);
  const notFound = await (await req('/restore', { headers: { cookie } })).text();
  assert.doesNotMatch(notFound, /restore/i, 'the path is not reflected back');
});

test('notice codes come from an allowlist with integer counts and validated fact links only', async () => {
  assert.equal(noticeFrom(new URLSearchParams('notice=saved')), 'Fact saved.');
  assert.equal(noticeFrom(new URLSearchParams('notice=<script>')), null);
  assert.equal(noticeFrom(new URLSearchParams('notice=constructor')), null);
  assert.equal(noticeFrom(new URLSearchParams('notice=__proto__')), null);
  assert.equal(noticeFrom(new URLSearchParams('notice=bulk&written=2&approved_not_written=x&skipped=1')), 'Saved 2, approved but not written 0, skipped 1.');
  assert.equal(noticeUrl('/inbox', 'bulk', { written: 3, skipped: 1 }), '/inbox?notice=bulk&written=3&approved_not_written=0&skipped=1');
  assert.equal(noticeFrom(new URLSearchParams('')), null);

  for (const code of ['saved', 'saved_unsigned', 'deleted', 'deleted_unsigned', 'approved', 'approved_unsigned', 'edited']) {
    const built = noticeUrl('/inbox', code, {}, { collection: 'shared', id: 'fact.one_2:3-4' });
    const params = new URL(built, ORIGIN).searchParams;
    assert.equal(params.get('fact_collection'), 'shared', code);
    assert.equal(params.get('fact_id'), 'fact.one_2:3-4', code);
    const parsed = noticeFrom(params, 'en');
    assert.equal(typeof parsed, 'object', code);
    assert.deepEqual(parsed.fact, { collection: 'shared', id: 'fact.one_2:3-4' }, code);
  }
  const itParsed = noticeFrom(new URLSearchParams('notice=saved&fact_collection=shared&fact_id=fact.one'), 'it');
  assert.deepEqual(itParsed, { text: 'Fatto salvato.', fact: { collection: 'shared', id: 'fact.one' } });

  // Rejected notice allows validated fact ref as plain text (no link).
  assert.equal(noticeUrl('/inbox', 'rejected', {}, { collection: 'shared', id: 'fact.one' }), '/inbox?notice=rejected&fact_collection=shared&fact_id=fact.one');
  assert.deepEqual(noticeFrom(new URLSearchParams('notice=rejected&fact_collection=shared&fact_id=fact.one')), { text: 'Proposal rejected.', fact: { collection: 'shared', id: 'fact.one' }, plainFact: true });
  assert.deepEqual(noticeFrom(new URLSearchParams('notice=rejected&fact_collection=shared&fact_id=fact.one'), 'it'), { text: 'Proposta rifiutata.', fact: { collection: 'shared', id: 'fact.one' }, plainFact: true });
  assert.equal(noticeFrom(new URLSearchParams('notice=rejected&fact_collection=shared&fact_id=<script>')), 'Proposal rejected.');

  // Disallowed code ignores fact ref in both noticeUrl and noticeFrom.
  assert.equal(noticeUrl('/inbox', 'already_handled', {}, { collection: 'shared', id: 'fact.one' }), '/inbox?notice=already_handled');
  assert.equal(noticeFrom(new URLSearchParams('notice=already_handled&fact_collection=shared&fact_id=fact.one')), 'That proposal was already handled.');

  // Invalid, HTML-like, path-like, missing-half and repeated identifiers fall back to the plain message.
  for (const bad of [
    { collection: '../etc', id: 'fact.one' },
    { collection: 'shared', id: '../etc/passwd' },
    { collection: 'shared', id: 'a/b' },
    { collection: 'shared', id: '<script>alert(1)</script>' },
    { collection: '<b>x</b>', id: 'fact.one' },
    { collection: 'shared', id: '' },
    { collection: '', id: 'fact.one' },
    { collection: 'shared', id: 'a'.repeat(129) },
    { collection: 'shared', id: '.leading-dot' }
  ]) {
    assert.equal(noticeUrl('/inbox', 'saved', {}, bad), '/inbox?notice=saved', JSON.stringify(bad));
    const sp = new URLSearchParams({ notice: 'saved', fact_collection: bad.collection, fact_id: bad.id });
    assert.equal(noticeFrom(sp), 'Fact saved.', JSON.stringify(bad));
  }
  assert.equal(noticeFrom(new URLSearchParams('notice=saved&fact_collection=shared')), 'Fact saved.');
  assert.equal(noticeFrom(new URLSearchParams('notice=saved&fact_id=fact.one')), 'Fact saved.');
  assert.equal(noticeFrom(new URLSearchParams('notice=saved&fact_collection=shared&fact_id=a&fact_id=b')), 'Fact saved.');

  // Rendered page includes escaped link to the fact, and ignores HTML-like params.
  const cookie = await session();
  const rendered = await (await req('/?notice=saved&fact_collection=shared&fact_id=fact.one', { headers: { cookie } })).text();
  assert.match(rendered, /<p class="notice" role="status">Fact saved\. <a href="\/library\/fact\/shared\/fact\.one">fact\.one<\/a><\/p>/);
  const rejRendered = await (await req('/?notice=rejected&fact_collection=shared&fact_id=fact.one', { headers: { cookie } })).text();
  assert.match(rejRendered, /<p class="notice" role="status">Proposal rejected\. fact\.one<\/p>/);
  assert.doesNotMatch(rejRendered, /href="\/library\/fact\/shared\/fact\.one"/);
  const badRendered = await (await req('/?notice=saved&fact_collection=shared&fact_id=%3Cscript%3E', { headers: { cookie } })).text();
  assert.match(badRendered, /<p class="notice" role="status">Fact saved\.<\/p>/);
  assert.doesNotMatch(badRendered, /<script>|\/library\/fact\//);

  // Pluralized imported and reindexed notices.
  assert.equal(noticeFrom(new URLSearchParams('notice=imported&proposed=1&already_known=0&skipped=0')), '1 proposal created, 0 already known, 0 skipped. Nothing is saved until you approve it.');
  assert.equal(noticeFrom(new URLSearchParams('notice=imported&proposed=2&already_known=1&skipped=0')), '2 proposals created, 1 already known, 0 skipped. Nothing is saved until you approve it.');
  assert.equal(noticeFrom(new URLSearchParams('notice=imported&proposed=1&already_known=0&skipped=0'), 'it'), '1 proposta creata, 0 già note, 0 saltate. Nulla viene salvato finché non lo approvi.');
  assert.equal(noticeFrom(new URLSearchParams('notice=imported&proposed=2&already_known=1&skipped=0'), 'it'), '2 proposte create, 1 già note, 0 saltate. Nulla viene salvato finché non lo approvi.');
  assert.equal(noticeFrom(new URLSearchParams('notice=reindexed&indexed=1')), 'Reindexed 1 fact.');
  assert.equal(noticeFrom(new URLSearchParams('notice=reindexed&indexed=3')), 'Reindexed 3 facts.');
  assert.equal(noticeFrom(new URLSearchParams('notice=reindexed&indexed=1'), 'it'), 'Reindicizzato 1 fatto.');
  assert.equal(noticeFrom(new URLSearchParams('notice=reindexed&indexed=3'), 'it'), 'Reindicizzati 3 fatti.');
});

test('POST /language accepts only NAV paths or strictly validated fact paths rebuilt via factHref', async () => {
  const cookie = await session();
  // Valid NAV path.
  const navOk = await post('/language', cookie, { language: 'it', return_to: '/inbox' });
  assert.equal(navOk.status, 303);
  assert.equal(navOk.headers.get('location'), '/inbox');
  // Valid fact path rebuilt via factHref.
  const factOk = await post('/language', cookie, { language: 'en', return_to: '/library/fact/shared/fact.one_2:3-4' });
  assert.equal(factOk.status, 303);
  assert.equal(factOk.headers.get('location'), '/library/fact/shared/fact.one_2%3A3-4');
  assert.equal(validReturnTo('/library/fact/shared/fact.one_2%3A3-4'), '/library/fact/shared/fact.one_2%3A3-4');
  // Reject external URLs, //host, encoded slashes, backslashes and other paths.
  for (const bad of [
    'https://evil.example',
    'http://127.0.0.1:43210/inbox',
    '//evil.example/inbox',
    '//127.0.0.1/library/fact/shared/ok',
    '/library/fact/shared/a%2Fb',
    '/library/fact/shared/a%252Fb',
    '/library/fact/sh%2Fared/ok',
    '/library/fact/shared/a\\b',
    '/library/fact/shared/a%5Cb',
    '/library/fact/shared/ok?extra=1',
    '/library/fact/shared/ok#frag',
    '/library/fact/shared',
    '/library/fact/shared/a/b',
    '/library/fact/.bad/ok',
    '/library/fact/shared/..',
    '/inbox?collection=shared',
    '/restore',
    '/settings/export',
    ''
  ]) {
    assert.equal(validReturnTo(bad), null, bad);
    const res = await post('/language', cookie, { language: 'it', return_to: bad });
    assert.equal(res.status, 400, bad);
  }
});

test('navigation shows waiting proposal count, caps at 99+, hides on zero/error, and localizes header wording', async () => {
  const cookie = await session();
  // Zero waiting: no nav-count badge.
  const emptyHtml = await (await req('/', { headers: { cookie } })).text();
  assert.match(emptyHtml, /<a href="\/inbox">Inbox<\/a>/);
  assert.doesNotMatch(emptyHtml, /nav-count/);
  assert.match(emptyHtml, /<dt><kbd>g<\/kbd> <kbd>t<\/kbd><\/dt><dd>Trust Center<\/dd>/);
  const itEmpty = await (await req('/', { headers: { cookie: `${cookie}; sm_studio_language=it` } })).text();
  assert.match(itEmpty, /data-open-help[^>]*>Scorciatoie <kbd>\?<\/kbd><\/button>/);
  assert.doesNotMatch(itEmpty, /data-open-help[^>]*>Aiuto /);

  // Add 3 pending proposals and 1 expired proposal (expired must not be counted).
  const insert = db.prepare('INSERT INTO memory_proposals(id,owner_id,collection_id,request_id,fact_id,operation,expected_version,payload_json,digest,status,creator,created_at_ms,expires_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const now = Date.now();
  for (let i = 1; i <= 3; i++) {
    await insert.bind(`p-${i}`, 'local-owner', 'shared', `req-${i}`, `f.${i}`, 'put', 0, '{}', `d-${i}`, 'pending', 'ai', now, now + 60_000).run();
  }
  await insert.bind('p-expired', 'local-owner', 'shared', 'req-expired', 'f.exp', 'put', 0, '{}', 'd-exp', 'pending', 'ai', now - 60_000, now - 1000).run();
  const threeHtml = await (await req('/', { headers: { cookie } })).text();
  assert.match(threeHtml, /<a href="\/inbox">Inbox <span class="nav-count">3<\/span><span class="visually-hidden"> waiting<\/span><\/a>/);
  const itThreeHtml = await (await req('/', { headers: { cookie: `${cookie}; sm_studio_language=it` } })).text();
  assert.match(itThreeHtml, /<a href="\/inbox">Inbox <span class="nav-count">3<\/span><span class="visually-hidden"> in attesa<\/span><\/a>/);

  // Over 99 waiting: caps at 99+.
  for (let i = 4; i <= 105; i++) {
    await insert.bind(`p-${i}`, 'local-owner', 'shared', `req-${i}`, `f.${i}`, 'put', 0, '{}', `d-${i}`, 'pending', 'ai', now, now + 60_000).run();
  }
  const cappedHtml = await (await req('/', { headers: { cookie } })).text();
  assert.match(cappedHtml, /<a href="\/inbox">Inbox <span class="nav-count">99\+<\/span><span class="visually-hidden"> waiting<\/span><\/a>/);

  // If the count query fails, the page still succeeds without the badge.
  let countQueries = 0;
  const brokenDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return sql => {
        if (String(sql).includes('FROM memory_proposals')) {
          countQueries++;
          return { bind: () => ({ first: async () => { throw new Error('count failed'); } }) };
        }
        return target.prepare(sql);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const brokenApp = createStudioApp(brokenDb, { origin: ORIGIN, explicitCollections: ['shared'], mountPages: [probe] });
  assert.equal((await brokenApp(new Request(`${ORIGIN}/`))).status, 403);
  assert.equal(countQueries, 0, 'unauthenticated requests do not query waiting count');
  const open = await brokenApp(new Request(`${ORIGIN}/open/${brokenApp.bootToken}`));
  const brokenCookie = open.headers.get('set-cookie').split(';')[0];
  assert.equal((await brokenApp(new Request(`${ORIGIN}/assets/studio.css`, { headers: { cookie: brokenCookie } }))).status, 200);
  assert.equal(countQueries, 0, 'asset requests do not query waiting count');
  const okRes = await brokenApp(new Request(`${ORIGIN}/`, { headers: { cookie: brokenCookie } }));
  assert.equal(okRes.status, 200);
  assert.equal(countQueries, 1);
  const okHtml = await okRes.text();
  assert.match(okHtml, /<a href="\/inbox">Inbox<\/a>/);
  assert.doesNotMatch(okHtml, /nav-count/);
});

test('router decodes parameters once and refuses unsafe paths', () => {
  const router = createRouter();
  router.get('/x/:a/:b', () => 1);
  assert.deepEqual(router.match('GET', '/x/one/two%20words').params, { a: 'one', b: 'two words' });
  assert.equal(router.match('GET', '/x/one/a%2Fb'), null);
  assert.equal(router.match('GET', '/x/one/%00'), null);
  assert.equal(router.match('GET', '/x/../two'), null);
  assert.equal(router.match('GET', '/x\\one/two'), null);
  assert.deepEqual(router.match('POST', '/x/a/b').methodNotAllowed, ['GET']);
  assert.equal(router.match('GET', 'x'), null);
});

test('POST /close runs the close callback after authentication and CSRF only', async () => {
  let closed = 0;
  const closing = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared'], mountPages: [probe], onClose: () => { closed++; } });
  const open = await closing(new Request(`${ORIGIN}/open/${closing.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const send = (headers, csrf = closing.csrf) => closing(new Request(`${ORIGIN}/close`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: `csrf=${csrf}` }));
  assert.equal((await send({ origin: ORIGIN })).status, 403);
  assert.equal((await send({ cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await send({ cookie, origin: ORIGIN }, 'nope')).status, 403);
  assert.equal(closed, 0);
  const ok = await send({ cookie, origin: ORIGIN });
  assert.equal(ok.status, 200);
  const okHtml = await ok.text();
  assert.match(okHtml, /<html lang="en">/);
  assert.match(okHtml, /Studio closed/);
  assert.match(okHtml, /The local Studio server is stopping\. You can close this tab\./);
  assert.equal(closed, 1);

  let closedIt = 0;
  const closingIt = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared'], mountPages: [probe], onClose: () => { closedIt++; } });
  const openIt = await closingIt(new Request(`${ORIGIN}/open/${closingIt.bootToken}`));
  const cookieIt = openIt.headers.get('set-cookie').split(';')[0];
  const resIt = await closingIt(new Request(`${ORIGIN}/close`, {
    method: 'POST',
    headers: { cookie: `${cookieIt}; sm_studio_language=it`, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: `csrf=${closingIt.csrf}`
  }));
  assert.equal(resIt.status, 200);
  const itHtml = await resIt.text();
  assert.match(itHtml, /<html lang="it">/);
  assert.match(itHtml, /Studio chiuso/);
  assert.match(itHtml, /Il server locale di Studio si sta arrestando\. Puoi chiudere questa scheda\./);
  assert.equal(closedIt, 1);
});

test('the shell and error paths never write to the database', async () => {
  const before = await writes();
  const cookie = await session();
  for (const path of ['/', '/boom', '/restore', '/assets/studio.css']) await req(path, { headers: { cookie } });
  await post('/bad', cookie, {});
  await post('/echo', cookie, { csrf: 'x' });
  assert.equal(await writes(), before);
});

const raw = (port, { method = 'GET', path = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
  });
  r.on('error', reject);
  r.end(body);
});

test('real server: loopback only, ephemeral port, Host check on the socket, idle timeout and idempotent close', async () => {
  const logs = [];
  const server = await startStudioServer(db, { explicitCollections: ['shared'], mountPages: [probe], openBrowser: false, handleSigint: false, log: line => logs.push(line), idleMs: 60_000 });
  try {
    assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(server.port, 0);
    assert.equal(server.app.guard.cookieName, 'sm_studio_session');
    assert.match(server.openUrl, new RegExp(`^${server.origin}/open/[A-Za-z0-9_-]{32}$`));
    assert.match(logs.join('\n'), /Open once in your browser/);
    const open = await raw(server.port, { path: new URL(server.openUrl).pathname });
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    assert.equal((await raw(server.port, { path: '/', headers: { cookie } })).status, 200);
    assert.equal((await raw(server.port, { path: '/', headers: { cookie, host: 'evil.example' } })).status, 403);
    assert.equal((await raw(server.port, { path: new URL(server.openUrl).pathname })).status, 403);
    // The server answers 413 and drops the connection while the client may still be writing: a reset is also a refusal.
    const tooBig = await raw(server.port, { method: 'POST', path: '/echo', headers: { cookie, origin: server.origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(400 * 1024) }, body: 'x'.repeat(400 * 1024) })
      .catch(error => ({ status: ['EPIPE', 'ECONNRESET'].includes(error.code) ? 413 : error.code }));
    assert.equal(tooBig.status, 413);
    const declaredOnly = await raw(server.port, { method: 'POST', path: '/echo', headers: { cookie, origin: server.origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(400 * 1024) }, body: 'x' }).catch(error => ({ status: error.code }));
    assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(declaredOnly.status));
    const closeRes = await raw(server.port, { method: 'POST', path: '/close', headers: { cookie, origin: server.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: `csrf=${server.app.csrf}` });
    assert.equal(closeRes.status, 200);
    await server.done;
  } finally { await server.close(); }
  await server.close();
  await assert.rejects(raw(server.port));
});

test('idle timeout closes the server', async () => {
  const server = await startStudioServer(db, { explicitCollections: ['shared'], mountPages: [probe], openBrowser: false, handleSigint: false, log: () => {}, idleMs: 50 });
  await server.done;
  await assert.rejects(raw(server.port));
});

/** A browser-like pooled keep-alive request; rejects if the response is aborted before 'end'. */
const pooled = (agent, port, { method = 'GET', path = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    res.on('aborted', () => reject(new Error('response aborted before it was complete')));
    res.on('error', reject);
  });
  r.on('error', reject);
  r.end(body);
});
const timeout = (promise, ms, label) => Promise.race([promise, new Promise((_, reject) => {
  const t = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  t.unref?.();
})]);

test('real server: Done (close server) flushes the confirmation on a keep-alive connection and stops accepting', async () => {
  const server = await startStudioServer(db, { explicitCollections: ['shared'], mountPages: [probe], openBrowser: false, handleSigint: false, log: () => {}, idleMs: 60_000 });
  const agent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1 });
  try {
    const open = await pooled(agent, server.port, { path: new URL(server.openUrl).pathname });
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await pooled(agent, server.port, { path: '/', headers: { cookie, connection: 'keep-alive' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.connection, 'keep-alive');
    const body = `csrf=${server.app.csrf}`;
    const started = Date.now();
    const closed = await pooled(agent, server.port, {
      method: 'POST', path: '/close',
      headers: { cookie, origin: server.origin, 'content-type': 'application/x-www-form-urlencoded', connection: 'keep-alive', 'content-length': Buffer.byteLength(body) },
      body
    });
    assert.equal(closed.status, 200);
    assert.match(closed.text, /<h1>Studio closed<\/h1>/);
    assert.match(closed.text, /The local Studio server is stopping\. You can close this tab\./);
    assert.equal(closed.headers.connection, 'close');
    await timeout(server.done, 1000, 'done');
    assert.ok(Date.now() - started < 1000, 'server closed promptly');
    await assert.rejects(pooled(agent, server.port, { path: '/', headers: { cookie } }), error => ['ECONNREFUSED', 'ECONNRESET'].includes(error.code));
  } finally { agent.destroy(); await server.close(); }
});

test('closing from the UI leaves no open handles and the child process exits', async () => {
  const script = `
    import { openLocalDb } from ${JSON.stringify(new URL('../../local/db.mjs', import.meta.url).href)};
    import { startStudioServer } from ${JSON.stringify(new URL('../../local/studio-server.mjs', import.meta.url).href)};
    const db = await openLocalDb(process.argv[1]);
    const server = await startStudioServer(db, { explicitCollections: ['shared'], openBrowser: false, handleSigint: false, log: line => console.log(line), idleMs: 60_000 });
    await server.done;
    db.close();
    console.log('studio exited');
  `;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, join(dir, 'child.db')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const waitFor = async (pattern, label) => {
    const deadline = Date.now() + 4000;
    while (!pattern.test(stdout)) {
      if (child.exitCode !== null) throw new Error(`${label}: child exited early (${child.exitCode}) ${stderr}`);
      if (Date.now() > deadline) throw new Error(`${label}: no output ${stdout} ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const exited = new Promise(resolve => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  try {
    await waitFor(/Open once in your browser:\s+(http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+)/, 'studio start');
    const openUrl = new URL(/\n\s+(http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+)/.exec(stdout)[1]);
    const port = Number(openUrl.port), origin = openUrl.origin;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const open = await pooled(agent, port, { path: openUrl.pathname });
      assert.equal(open.status, 303);
      const cookie = open.headers['set-cookie'][0].split(';')[0];
      const page = await pooled(agent, port, { path: '/', headers: { cookie, connection: 'keep-alive' } });
      assert.equal(page.status, 200);
      const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)[1];
      const body = `csrf=${csrf}`;
      const closed = await pooled(agent, port, { method: 'POST', path: '/close', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', connection: 'keep-alive', 'content-length': Buffer.byteLength(body) }, body });
      assert.equal(closed.status, 200);
      assert.match(closed.text, /Studio closed/);
      assert.equal(closed.headers.connection, 'close');
      const result = await timeout(exited, 2000, 'child process exit');
      assert.equal(result.code, 0, stderr);
      assert.match(stdout, /studio exited/);
      await assert.rejects(pooled(new Agent(), port, { path: '/' }));
    } finally { agent.destroy(); }
  } finally {
    if (child.exitCode === null) child.kill();
    await rm(join(dir, 'child.db'), { force: true }).catch(() => {});
    await rm(join(dir, 'child.db-wal'), { force: true }).catch(() => {});
    await rm(join(dir, 'child.db-shm'), { force: true }).catch(() => {});
  }
});

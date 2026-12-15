/** Shared local-UI security helpers: tokens, cookies, boot link, Origin/CSRF, body limits, CSP, real loopback server. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';
import { createSessionGuard, parseCookies, safeEq, randomToken, hostMatches, readLimitedText, reviewCsp, studioCsp, startEphemeralServer } from '../../local/web-security.mjs';

const ORIGIN = 'http://127.0.0.1:43210';
const req = (path, init = {}) => new Request(ORIGIN + path, init);

test('tokens are long random base64url strings and compared timing-safely', () => {
  const a = randomToken(), b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(safeEq(a, a), true);
  assert.equal(safeEq(a, b), false);
  assert.equal(safeEq('', ''), false);
  assert.equal(safeEq(undefined, undefined), false);
  assert.equal(safeEq('abc', 'abcd'), false);
});

test('cookie parser ignores malformed pairs and keeps the first duplicate', () => {
  assert.deepEqual({ ...parseCookies('a=1; b=2') }, { a: '1', b: '2' });
  assert.deepEqual({ ...parseCookies('=x; novalue; a=1; a=2') }, { a: '1' });
  assert.deepEqual({ ...parseCookies(null) }, {});
  assert.equal(Object.getPrototypeOf(parseCookies('a=1')), null);
  assert.equal(parseCookies('__proto__=x').__proto__, 'x');
});

test('boot link works once, mismatches are denied, session cookie is HttpOnly SameSite=Strict', () => {
  const guard = createSessionGuard({ cookieName: 'sm_test', origin: ORIGIN });
  assert.equal(guard.boot(req('/library'), new URL(ORIGIN + '/library')).state, 'none');
  assert.equal(guard.boot(req(`/open/${guard.bootToken}`, { method: 'POST' }), new URL(`${ORIGIN}/open/${guard.bootToken}`)).state, 'none');
  assert.equal(guard.boot(req('/open/wrong'), new URL(`${ORIGIN}/open/wrong`)).state, 'denied');
  const first = guard.boot(req(`/open/${guard.bootToken}`), new URL(`${ORIGIN}/open/${guard.bootToken}`));
  assert.equal(first.state, 'ok');
  assert.match(first.cookie, /^sm_test=[A-Za-z0-9_-]{32}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal(guard.boot(req(`/open/${guard.bootToken}`), new URL(`${ORIGIN}/open/${guard.bootToken}`)).state, 'denied');
  const cookie = first.cookie.split(';')[0];
  assert.equal(guard.authenticated(req('/', { headers: { cookie } })), true);
  assert.equal(guard.authenticated(req('/', { headers: { cookie: 'sm_test=other' } })), false);
  assert.equal(guard.authenticated(req('/')), false);
});

test('Origin, CSRF and Host checks reject missing and foreign values', () => {
  const guard = createSessionGuard({ cookieName: 'c', origin: ORIGIN });
  assert.equal(guard.originOk(req('/', { headers: { origin: ORIGIN } })), true);
  assert.equal(guard.originOk(req('/')), false);
  assert.equal(guard.originOk(req('/', { headers: { origin: 'https://evil.example' } })), false);
  assert.equal(guard.csrfOk(new URLSearchParams({ csrf: guard.csrf })), true);
  assert.equal(guard.csrfOk(new URLSearchParams({ csrf: 'wrong' })), false);
  assert.equal(guard.csrfOk(new URLSearchParams()), false);
  assert.equal(hostMatches('127.0.0.1:43210', ORIGIN), true);
  assert.equal(hostMatches('localhost:43210', ORIGIN), false);
  assert.equal(hostMatches('evil.example', ORIGIN), false);
  assert.equal(hostMatches(undefined, ORIGIN), false);
});

test('bounded body read stops over the limit', async () => {
  assert.equal(await readLimitedText(req('/', { method: 'POST', body: 'abcd' }), 10), 'abcd');
  assert.equal(await readLimitedText(req('/', { method: 'POST', body: 'x'.repeat(50) }), 10), null);
  assert.equal(await readLimitedText(req('/'), 10), '');
});

test('CSP builders never allow inline script or style', () => {
  assert.match(reviewCsp('HASH'), /style-src 'sha256-HASH'/);
  const studio = studioCsp();
  for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) assert.ok(studio.includes(part), part);
  assert.doesNotMatch(studio, /unsafe-inline|unsafe-eval|https?:|\*/);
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

test('real loopback server: Host check, body limit, idle timer and idempotent close', async () => {
  const server = await startEphemeralServer({ createApp: () => async () => new Response('ok'), maxBodyBytes: 100, idleMs: 60_000, sigint: false });
  try {
    assert.equal(new URL(server.origin).hostname, '127.0.0.1');
    assert.equal((await raw(server.port)).status, 200);
    assert.equal((await raw(server.port, { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await raw(server.port, { headers: { host: `localhost:${server.port}` } })).status, 403);
    const big = await raw(server.port, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '500' }, body: 'x'.repeat(500) });
    assert.equal(big.status, 413);
    assert.equal((await raw(server.port, { method: 'POST', body: 'small' })).status, 200);
  } finally { await server.close(); }
  await server.close();
  await server.done;
});

test('idle timer closes the server without an open request', async () => {
  const server = await startEphemeralServer({ createApp: () => async () => new Response('ok'), idleMs: 40, sigint: false });
  await server.done;
  await assert.rejects(raw(server.port));
});

test('a throwing app yields a generic 500 without details', async () => {
  const server = await startEphemeralServer({ createApp: () => async () => { throw new Error('secret path /tmp/x'); }, sigint: false });
  try {
    const res = await raw(server.port);
    assert.equal(res.status, 500);
    assert.doesNotMatch(res.text, /secret|\/tmp/);
  } finally { await server.close(); }
});

test('listens on loopback only', async () => {
  const server = await startEphemeralServer({ createApp: () => async () => new Response('ok'), sigint: false });
  try {
    assert.equal(server.address, '127.0.0.1');
    assert.equal(server.origin, `http://127.0.0.1:${server.port}`);
  } finally { await server.close(); }
});

/** Like a browser: one pooled keep-alive socket, and reject truncated responses instead of hiding them. */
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

test('close flushes a complete response on a keep-alive connection, then stops accepting connections', async () => {
  const server = await startEphemeralServer({
    createApp: ({ close }) => async request => {
      if (new URL(request.url).pathname === '/close') {
        close();
        return new Response('<!doctype html><p>Studio closed</p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('ok');
    },
    idleMs: 60_000, sigint: false
  });
  const agent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1 });
  try {
    const first = await pooled(agent, server.port);
    assert.equal(first.status, 200);
    assert.equal(first.headers.connection, 'keep-alive');
    const started = Date.now();
    const closed = await pooled(agent, server.port, { method: 'POST', path: '/close', headers: { connection: 'keep-alive', 'content-type': 'application/x-www-form-urlencoded', 'content-length': '0' } });
    assert.equal(closed.status, 200);
    assert.equal(closed.text, '<!doctype html><p>Studio closed</p>');
    assert.equal(closed.headers.connection, 'close');
    await timeout(server.done, 1000, 'done');
    assert.ok(Date.now() - started < 1000, 'server closed promptly');
    await assert.rejects(pooled(agent, server.port), error => ['ECONNREFUSED', 'ECONNRESET'].includes(error.code));
  } finally { agent.destroy(); await server.close(); }
});

test('close lets an in-flight response finish writing and does not wait for idle keep-alive sockets', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = await startEphemeralServer({
    createApp: () => async request => {
      if (new URL(request.url).pathname === '/slow') { await gate; return new Response('full body', { status: 200 }); }
      return new Response('ok');
    },
    idleMs: 60_000, sigint: false
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 2 });
  try {
    // Open an idle keep-alive socket to make sure shutdown does not wait for it.
    assert.equal((await pooled(agent, server.port, { path: '/' })).status, 200);
    const pending = pooled(agent, server.port, { path: '/slow' });
    await new Promise(resolve => setTimeout(resolve, 40));
    const closing = server.close();
    release();
    const response = await timeout(pending, 1000, 'in-flight response');
    assert.equal(response.status, 200);
    assert.equal(response.text, 'full body');
    assert.equal(response.headers.connection, 'close');
    await timeout(closing, 1000, 'done');
    await assert.rejects(pooled(new Agent(), server.port), error => error.code === 'ECONNREFUSED');
  } finally { agent.destroy(); await server.close(); }
});

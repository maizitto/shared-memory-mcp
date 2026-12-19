/** Ephemeral local web review (masitto-style): single-use boot token, strict CSP, origin/CSRF, edit, approve-all. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Agent, request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine } from '../../local/runtime.mjs';
import { createLocalReviewApp, LOCAL_STYLE, LOCAL_STYLE_HASH } from '../../local/web-review.mjs';

let dir, path, db, context, closed, app;
const ORIGIN = 'http://127.0.0.1:43210';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'local-web-review-'));
  path = join(dir, 'memory.db');
  db = await openLocalDb(path);
  context = createLocalContext(db, { client: 'web-test', collections: ['shared', 'aurora'] });
  closed = false;
  app = createLocalReviewApp(db, { origin: ORIGIN, collections: ['shared', 'aurora'], onClose: () => { closed = true; } });
});
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const call = async (name, args) => JSON.parse(JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)).result.content[0].text);
const form = (fields) => new URLSearchParams(fields).toString();
const hiddenVal = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)?.[1];

test('local web review requires single-use boot token, enforces CSP/Origin/CSRF, and supports approve, multi-line edit, reject and close', async () => {
  assert.equal(LOCAL_STYLE_HASH, createHash('sha256').update(LOCAL_STYLE).digest('base64'));
  await call('propose_fact', { collection: 'shared', fact_id: 'xss.check', operation: 'put', expected_version: 0, content: '<script>alert(1)</script> safe text', source: 'web test' });
  await call('propose_fact', { collection: 'aurora', fact_id: 'aurora.db', operation: 'put', expected_version: 0, content: 'Draft line', source: 'web test' });

  // Unauthenticated access denied.
  assert.equal((await app(new Request(`${ORIGIN}/`))).status, 403);

  // Single-use boot token opens session cookie and redirects to /.
  const openRes = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  assert.equal(openRes.status, 303);
  const cookie = openRes.headers.get('set-cookie').split(';')[0];
  assert.match(openRes.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Path=\//);
  assert.equal((await app(new Request(`${ORIGIN}/open/${app.bootToken}`))).status, 403, 'boot token is single-use');

  const pageRes = await app(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  assert.equal(pageRes.status, 200);
  const csp = pageRes.headers.get('content-security-policy');
  assert.match(csp, new RegExp(`sha256-${LOCAL_STYLE_HASH.replace(/[+/=]/g, m => '\\' + m)}`));
  const html = await pageRes.text();
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.match(html, /Shared Memory<i>\.<\/i>/);

  const csrf = hiddenVal(html, 'csrf');
  assert.ok(csrf);

  // Foreign or missing Origin rejected on POST.
  const noOrigin = await app(new Request(`${ORIGIN}/close`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ csrf }) }));
  assert.equal(noOrigin.status, 403);
  const badOrigin = await app(new Request(`${ORIGIN}/close`, { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: form({ csrf }) }));
  assert.equal(badOrigin.status, 403);
  const badCsrf = await app(new Request(`${ORIGIN}/close`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ csrf: 'wrong' }) }));
  assert.equal(badCsrf.status, 403);

  // Reject first proposal, multi-line edit second proposal.
  const p1 = await call('propose_fact', { collection: 'shared', fact_id: 'xss.check', operation: 'put', expected_version: 0, content: '<script>alert(1)</script> safe text', source: 'web test' });
  const p2 = await call('propose_fact', { collection: 'aurora', fact_id: 'aurora.db', operation: 'put', expected_version: 0, content: 'Draft line', source: 'web test' });

  const rejectRes = await app(new Request(`${ORIGIN}/reject`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ csrf, collection: 'shared', proposal_id: p1.proposal_id })
  }));
  assert.equal(rejectRes.status, 303);
  assert.equal((await call('get_fact', { collection: 'shared', id: 'xss.check' })).error, 'NOT_FOUND');

  const editRes = await app(new Request(`${ORIGIN}/edit`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ csrf, collection: 'aurora', proposal_id: p2.proposal_id, expected_digest: p2.digest, content: 'Line A\nLine B' })
  }));
  assert.equal(editRes.status, 303);
  const saved = await call('get_fact', { collection: 'aurora', id: 'aurora.db' });
  assert.equal(saved.content, 'Line A\nLine B');
  assert.equal(saved.actor, 'connection:owner-edit');

  // Approve-all across a collection, then close server.
  const p3 = await call('propose_fact', { collection: 'shared', fact_id: 'one', operation: 'put', expected_version: 0, content: 'One', source: 's' });
  const p4 = await call('propose_fact', { collection: 'shared', fact_id: 'two', operation: 'put', expected_version: 0, content: 'Two', source: 's' });
  const allParams = new URLSearchParams({ csrf, collection: 'shared' });
  allParams.append('item', `${p3.proposal_id}:${p3.digest}`);
  allParams.append('item', `${p4.proposal_id}:${p4.digest}`);
  const allRes = await app(new Request(`${ORIGIN}/approve-all`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: allParams.toString()
  }));
  assert.equal(allRes.status, 303);
  assert.equal((await call('list_facts', { collection: 'shared' })).facts.length, 2);

  assert.equal(closed, false);
  const closeRes = await app(new Request(`${ORIGIN}/close`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ csrf })
  }));
  assert.equal(closeRes.status, 200);
  assert.equal(closed, true);
});

async function openReview() {
  const response = await app(new Request(ORIGIN + '/open/' + app.bootToken));
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const html = await (await app(new Request(ORIGIN + '/', { headers: { cookie } }))).text();
  const post = async (path, fields, items = []) => {
    const body = new URLSearchParams({ csrf: hiddenVal(html, 'csrf'), collection: 'shared', ...fields });
    for (const item of items) body.append('item', item.proposal_id + ':' + item.digest);
    const res = await app(new Request(ORIGIN + path, { method: 'POST', headers: { cookie, origin: ORIGIN }, body }));
    assert.equal(res.status, 303);
    return new URL(res.headers.get('location'), ORIGIN).searchParams.get('msg');
  };
  return { html, post };
}

test('web review shows validity and keeps invalid edits pending until a valid digest-bound edit', async () => {
  const p = await call('propose_fact', {
    collection: 'shared', fact_id: 'web.dates', operation: 'put', expected_version: 0,
    content: 'Draft', source: 'fixture', valid_from: '2020-03-10', expires_at: '2099-12-01'
  });
  const { html, post } = await openReview();
  assert.match(html, /Valid from.*2020-03-10.*Valid until.*2099-12-01/);
  assert.ok(html.includes(new Date(p.expires_at_ms).toISOString()));
  assert.match(html, /action="\/edit".*expected_digest.*maxlength="8000"/);
  const fields = { proposal_id: p.proposal_id, expected_digest: p.digest };
  for (const content of ['x'.repeat(8001), 'a\0b', '   ']) {
    assert.match(await post('/edit', { ...fields, content }), /8000/);
  }
  assert.match(await post('/edit', { ...fields, expected_digest: 'wrong', content: 'Edited' }), /digest/);
  assert.equal((await call('get_fact', { collection: 'shared', id: 'web.dates' })).error, 'NOT_FOUND');
  const content = 'x'.repeat(7998) + '\r\ny';
  assert.match(await post('/edit', { ...fields, content }), /edited and saved/);
  const fact = await call('get_fact', { collection: 'shared', id: 'web.dates' });
  assert.equal(fact.content, content.replace('\r\n', '\n'));
  assert.equal(fact.expires_at, p.command.expires_at);
});

/** Pooled keep-alive request like a real browser; a truncated body rejects instead of passing. */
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

test('review --web: Done closes after a complete keep-alive response and the process exits', async () => {
  const script = `
    import { openLocalDb } from ${JSON.stringify(new URL('../../local/db.mjs', import.meta.url).href)};
    import { startLocalWebReview } from ${JSON.stringify(new URL('../../local/web-review.mjs', import.meta.url).href)};
    const db = await openLocalDb(process.argv[1]);
    await startLocalWebReview(db, { collections: ['shared'], openBrowser: false });
    db.close();
    console.log('review exited');
  `;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, join(dir, 'review-child.db')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  const agent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1 });
  try {
    const deadline = Date.now() + 4000;
    while (!/Open once in your browser:\s+(http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+)/.test(stdout)) {
      if (child.exitCode !== null) throw new Error(`review child exited early (${child.exitCode}) ${stderr}`);
      if (Date.now() > deadline) throw new Error(`review did not start: ${stdout} ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const openUrl = new URL(/\n\s+(http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+)/.exec(stdout)[1]);
    const port = Number(openUrl.port), origin = openUrl.origin;
    const open = await pooled(agent, port, { path: openUrl.pathname });
    assert.equal(open.status, 303);
    const cookie = open.headers['set-cookie'][0].split(';')[0];
    const page = await pooled(agent, port, { path: '/', headers: { cookie, connection: 'keep-alive' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.connection, 'keep-alive');
    const csrf = hiddenVal(page.text, 'csrf');
    const body = form({ csrf });
    const started = Date.now();
    const closed = await pooled(agent, port, {
      method: 'POST', path: '/close',
      headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded', connection: 'keep-alive', 'content-length': Buffer.byteLength(body) },
      body
    });
    assert.equal(closed.status, 200);
    assert.match(closed.text, /Local review server closed\. You can close this tab\./);
    assert.equal(closed.headers.connection, 'close');
    const result = await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('review child did not exit')), 10000))]);
    assert.equal(result.code, 0, stderr);
    assert.ok(Date.now() - started < 10000);
    assert.match(stdout, /review exited/);
    await assert.rejects(pooled(new Agent(), port, { path: '/' }));
  } finally {
    agent.destroy();
    if (child.exitCode === null) child.kill();
  }
});

test('bulk web review reports conflicting and stale proposals as separate outcomes', async () => {
  const proposal = { collection: 'shared', fact_id: 'web.same', operation: 'put', expected_version: 0, source: 'fixture' };
  const items = [];
  for (const content of ['First', 'Second', 'Rejected']) items.push(await call('propose_fact', { ...proposal, content }));
  const { post } = await openReview();
  await post('/reject', { proposal_id: items[2].proposal_id });
  assert.equal(await post('/approve-all', {}, items), 'Saved 1, approved but not written 1, skipped 1.');
  assert.equal((await call('get_fact', { collection: 'shared', id: 'web.same' })).version, 1);
});

test('review keeps its 0.7 route set and cookie name after the shared-security refactor', async () => {
  const open = await app(new Request(ORIGIN + '/open/' + app.bootToken));
  assert.match(open.headers.get('set-cookie'), /^sm_local_review=[A-Za-z0-9_-]{32}; HttpOnly; SameSite=Strict; Path=\/$/);
  const cookie = open.headers.get('set-cookie').split(';')[0];
  for (const path of ['/library', '/restore', '/settings', '/api/facts']) assert.equal((await app(new Request(ORIGIN + path, { method: 'POST', headers: { cookie, origin: ORIGIN }, body: 'csrf=x' }))).status, 403);
  assert.equal((await app(new Request(ORIGIN + '/library', { headers: { cookie } }))).status, 405);
  assert.equal((await app(new Request(ORIGIN + '/open/not-the-token'))).status, 403);
});

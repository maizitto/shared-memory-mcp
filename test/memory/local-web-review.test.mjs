/** Ephemeral local web review (masitto-style): single-use boot token, strict CSP, origin/CSRF, edit, approve-all. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
    body: form({ csrf, collection: 'aurora', proposal_id: p2.proposal_id, content: 'Line A\nLine B' })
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

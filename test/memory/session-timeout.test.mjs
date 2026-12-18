/** Lot C 0.9.2: session signer inactivity/absolute timeout, explicit CSRF lock, read-only after lock, both web surfaces. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb, LOCAL_OWNER } from '../../local/db.mjs';
import { createLocalKey, resolveSessionSigner, resolveSigner } from '../../local/keys.mjs';
import { createSignerSession, sessionIdleMinutes, SESSION_IDLE_MS, SESSION_ABSOLUTE_MS } from '../../local/signer-session.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { createStudioApp, startStudioServer } from '../../local/studio-server.mjs';
import { createLocalReviewApp, startLocalWebReview } from '../../local/web-review.mjs';
import { registerExternalSignerKey } from '../../local/external-signer.mjs';
import { generateOwnerKeyPair } from '../../src/memory/attestation.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const ORIGIN = 'http://127.0.0.1:43210';
const owner = ownerPrincipal({ collections: ['shared'] });
const writer = assistantPrincipal({ client: 'session-timeout-test', collections: ['shared'] });
let dir, db;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'session-timeout-')); db = await openLocalDb(join(dir, 'memory.db')); });
afterEach(async () => { try { db.close(); } catch { /* closed */ } await rm(dir, { recursive: true, force: true }); });

const hiddenVal = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)?.[1];
const form = fields => new URLSearchParams(fields).toString();
async function proposeProposal(id) {
  return proposeFact(db, writer, { collection: 'shared', fact_id: id, operation: 'put', expected_version: 0,
    content: `Fictional ${id} for session timeout.`, source: 'fictional session timeout', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
}
async function snapshot() {
  const tables = ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts', 'memory_receipt_attestations', 'memory_purges', 'memory_purge_attestations'];
  const out = {};
  for (const table of tables) out[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
  return JSON.stringify(out);
}
async function unlock(keysDir, now) {
  const result = await resolveSessionSigner(db, { keysDir, owner: LOCAL_OWNER, now });
  assert.equal(result.status, 'unlocked');
  assert.ok(result.session, 'file-backed signer gets a managed session');
  return result;
}
async function studioClient(sessionResult, keysDir) {
  const app = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared'], keysDir, signer: sessionResult.signer, session: sessionResult.session });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const request = (path, init = {}) => app(new Request(ORIGIN + path, { ...init, headers: { cookie, ...init.headers } }));
  const get = path => request(path);
  const post = (path, fields = {}, { csrf = app.csrf, headers = {} } = {}) => request(path, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: form({ csrf, ...fields })
  });
  return { app, cookie, get, post };
}
async function reviewClient(sessionResult, keysDir) {
  const app = createLocalReviewApp(db, { origin: ORIGIN, collections: ['shared'], keysDir, signer: sessionResult.signer, session: sessionResult.session });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const request = (path, init = {}) => app(new Request(ORIGIN + path, { ...init, headers: { cookie, ...init.headers } }));
  const get = path => request(path);
  const post = (path, fields = {}, { csrf = app.csrf, headers = {} } = {}) => request(path, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: form({ csrf, ...fields })
  });
  return { app, cookie, get, post };
}
const messageOf = res => decodeURIComponent(res.headers.get('location') ?? '');

test('session controller: inactivity, absolute limit, signature activity, explicit lock, dispose and real timer', async () => {
  assert.equal(sessionIdleMinutes(1), 1);
  assert.equal(sessionIdleMinutes('60'), 60);
  for (const bad of [0, 61, -1, 'x', 1.5]) assert.throws(() => sessionIdleMinutes(bad), error => error.code === 'INVALID_ARGUMENTS');
  assert.equal(SESSION_IDLE_MS, 10 * 60 * 1000);
  assert.equal(SESSION_ABSOLUTE_MS, 60 * 60 * 1000);

  let time = 1_900_000_000_000;
  let signatures = 0;
  const raw = { key_id: 'k-0123456789abcdef01234567', alg: 'ES256', encrypted: true, sign: async hash => { signatures++; return `fictional-signature-${hash}`; } };
  const controller = createSignerSession({ signer: raw, now: () => time });
  assert.equal(controller.status().status, 'unlocked');
  time += 9 * 60 * 1000;
  assert.equal(controller.status().status, 'unlocked');
  assert.equal(await controller.current().sign('a'), 'fictional-signature-a');
  assert.equal(signatures, 1, 'a signature refreshes inactivity');
  time += 9 * 60 * 1000;
  assert.equal(controller.status().status, 'unlocked', 'inactivity is measured from the last signature');
  time += 2 * 60 * 1000;
  assert.equal(controller.status().status, 'locked');
  assert.equal(controller.status().code, 'SESSION_EXPIRED');
  assert.equal(controller.status().reason, 'inactivity');
  assert.throws(() => controller.current(), error => error.code === 'SESSION_EXPIRED');
  assert.throws(() => controller.managed.key_id, error => error.code === 'SESSION_EXPIRED');

  let absoluteTime = 1_900_000_000_000;
  const absolute = createSignerSession({ signer: raw, now: () => absoluteTime });
  for (let minute = 9; minute <= 54; minute += 9) {
    absoluteTime += 9 * 60 * 1000;
    assert.equal(absolute.status().status, 'unlocked', `still unlocked at ${minute} minutes with activity`);
    await absolute.current().sign('b');
  }
  absoluteTime += 6 * 60 * 1000; // 60 minutes from unlock, only 6 from last signature
  const absoluteState = absolute.status();
  assert.equal(absoluteState.status, 'locked');
  assert.equal(absoluteState.code, 'SESSION_EXPIRED');
  assert.equal(absoluteState.reason, 'absolute');
  assert.throws(() => absolute.current(), error => error.code === 'SESSION_EXPIRED');

  // Explicit lock is immediate, permanent for the object and applies even to an unencrypted signer.
  const plain = { key_id: 'k-0123456789abcdef01234567', alg: 'ES256', encrypted: false, sign: async () => 'x' };
  const locked = createSignerSession({ signer: plain, now: () => time });
  locked.lock('explicit');
  assert.equal(locked.status().status, 'locked');
  assert.equal(locked.status().code, 'SESSION_LOCKED');
  assert.equal(locked.status().reason, 'explicit');
  assert.throws(() => locked.current(), error => error.code === 'SESSION_LOCKED');
  assert.equal(locked.dispose().status, 'locked');
  assert.equal(locked.status().reason, 'explicit');

  // Programmatic shorter inactivity minutes and disposal are honored.
  let configTime = 1_900_000_000_000;
  const configured = createSignerSession({ signer: raw, now: () => configTime, inactivityMs: 2 * 60 * 1000 });
  configTime += 90 * 1000;
  assert.equal(configured.status().status, 'unlocked');
  configTime += 31 * 1000;
  assert.equal(configured.status().reason, 'inactivity');
  const disposed = createSignerSession({ signer: raw, now: () => configTime });
  assert.equal(disposed.dispose().reason, 'closed');
  assert.equal(disposed.status().code, 'SESSION_LOCKED');

  // Real timer (default Date.now) locks without any request.
  const realIdle = createSignerSession({ signer: raw, inactivityMs: 25, absoluteMs: 1000 });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(realIdle.status().status, 'locked');
  assert.equal(realIdle.status().reason, 'inactivity');
  const realAbsolute = createSignerSession({ signer: raw, inactivityMs: 1000, absoluteMs: 25 });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(realAbsolute.status().status, 'locked');
  assert.equal(realAbsolute.status().reason, 'absolute');
});

test('Studio HTTP: positive signed write, GET polling does not extend inactivity, expired session is read-only, explicit CSRF lock blocks all writes', async () => {
  const keysDir = join(dir, 'keys');
  const key = await createLocalKey(db, { keysDir, label: 'fictional unencrypted session key' }); // unencrypted on purpose
  let time = 1_900_000_000_000;
  const p = await proposeProposal('studio.positive');

  // Positive: unlocked Studio signs an approval and shows the Block control.
  const first = await unlock(keysDir, () => time);
  const studio = await studioClient(first, keysDir);
  const initial = await (await studio.get('/')).text();
  assert.doesNotMatch(initial, /Read-only session/);
  assert.match(initial, /form method="post" action="\/lock"/);
  const csrf = hiddenVal(initial, 'csrf');
  const approved = await studio.post('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest }, { csrf });
  assert.equal(approved.status, 303);
  assert.match(messageOf(approved), /notice=approved/);
  const savedRow = await db.prepare(`SELECT r.request_id,a.key_id FROM memory_receipts r JOIN memory_receipt_attestations a
    ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id WHERE r.fact_id='studio.positive'`).first();
  assert.equal(savedRow?.key_id, key.key_id);

  // Inactivity expiry after GET polling: reads must not refresh the signer session.
  const p2 = await proposeProposal('studio.expired');
  const p3 = await proposeProposal('studio.reject.blocked');
  time += 5 * 60 * 1000;
  for (let i = 0; i < 3; i++) assert.equal((await studio.get('/')).status, 200);
  time += 6 * 60 * 1000; // 11 minutes since last actual signature; GETs happened at minute 5
  const expiredPage = await (await studio.get('/')).text();
  assert.match(expiredPage, /Read-only session/);
  assert.match(expiredPage, /SESSION_EXPIRED/);
  assert.equal(first.session.status().status, 'locked');
  const before = await snapshot();
  const blockedSave = await studio.post('/library/save', { collection: 'shared', fact_id: 'studio.after.lock', expected_version: '0', content: 'Fictional blocked after timeout.', source: 'session test' }, { csrf });
  assert.equal(blockedSave.status, 409);
  assert.match(await blockedSave.text(), /expired|locks/i);
  const blockedReject = await studio.post('/inbox/reject', { collection: 'shared', proposal_id: p3.proposal_id }, { csrf });
  assert.equal(blockedReject.status, 409, 'reject is a write and is refused in read-only session');
  assert.equal(await snapshot(), before, 'no fact, proposal, receipt or attestation changed after expiry');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE id='studio.after.lock'").first()).n, 0);
  assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(p3.proposal_id).first()).status, 'pending');

  // Explicit lock protected by CSRF; immediate and no automatic reopen for an unencrypted key.
  const second = await unlock(keysDir, () => time);
  const studio2 = await studioClient(second, keysDir);
  const page2 = await (await studio2.get('/')).text();
  const csrf2 = hiddenVal(page2, 'csrf');
  const attempted = await studio2.post('/lock', {}, { csrf: 'wrong' });
  assert.equal(attempted.status, 403);
  assert.equal(second.session.status().status, 'unlocked');
  const lockRes = await studio2.post('/lock', {}, { csrf: csrf2 });
  assert.equal(lockRes.status, 303);
  assert.equal(second.session.status().status, 'locked');
  assert.equal(second.session.status().code, 'SESSION_LOCKED');
  assert.equal(second.session.status().reason, 'explicit');
  assert.match(await (await studio2.get('/')).text(), /Read-only session/);
  const beforeLock = await snapshot();
  assert.equal((await studio2.post('/library/save', { collection: 'shared', fact_id: 'studio.explicit.lock', expected_version: '0', content: 'Fictional blocked after explicit lock.', source: 'session test' }, { csrf: csrf2 })).status, 409);
  assert.equal((await studio2.post('/inbox/reject', { collection: 'shared', proposal_id: p3.proposal_id }, { csrf: csrf2 })).status, 409);
  assert.equal(await snapshot(), beforeLock, 'explicit lock prevents every write even with an unencrypted key');
  await assert.rejects(resolveSigner(db, { keysDir, owner: LOCAL_OWNER, session: second.session }), error => error.code === 'SESSION_LOCKED');

  // Absolute limit cannot be refreshed by activity (inactivity configured to 60 min).
  const absolute = await resolveSessionSigner(db, { keysDir, owner: LOCAL_OWNER, now: () => time, inactivityMs: 60 * 60 * 1000 });
  assert.equal(absolute.status, 'unlocked');
  const studio3 = await studioClient(absolute, keysDir);
  const csrf3 = hiddenVal(await (await studio3.get('/')).text(), 'csrf');
  time += 59 * 60 * 1000;
  const positive59 = await studio3.post('/library/save', { collection: 'shared', fact_id: 'studio.absolute.before', expected_version: '0', content: 'Fictional before absolute limit.', source: 'session test' }, { csrf: csrf3 });
  assert.equal(positive59.status, 303, 'a signature at minute 59 succeeds and refreshes only inactivity');
  time += 2 * 60 * 1000; // minute 61 from unlock, only 2 minutes since signature
  assert.equal(absolute.session.status().status, 'locked');
  assert.equal(absolute.session.status().reason, 'absolute');
  const beforeAbsolute = await snapshot();
  const blockedAbsolute = await studio3.post('/library/save', { collection: 'shared', fact_id: 'studio.absolute.after', expected_version: '0', content: 'Fictional after absolute limit.', source: 'session test' }, { csrf: csrf3 });
  assert.equal(blockedAbsolute.status, 409);
  assert.equal(await snapshot(), beforeAbsolute);
});

test('review --web HTTP: positive approval, polling does not extend inactivity, expired session is read-only, explicit CSRF lock blocks all writes', async () => {
  const keysDir = join(dir, 'keys');
  const key = await createLocalKey(db, { keysDir, label: 'fictional unencrypted review key' });
  let time = 1_900_000_000_000;
  const p = await proposeProposal('review.positive');
  const first = await unlock(keysDir, () => time);
  const review = await reviewClient(first, keysDir);
  const initial = await (await review.get('/')).text();
  assert.doesNotMatch(initial, /Read-only session/);
  assert.match(initial, /form method="post" action="\/lock"/);
  const csrf = hiddenVal(initial, 'csrf');
  const approved = await review.post('/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest }, { csrf });
  assert.equal(approved.status, 303);
  assert.match(messageOf(approved), /saved/);
  const savedRow = await db.prepare(`SELECT r.request_id,a.key_id FROM memory_receipts r JOIN memory_receipt_attestations a
    ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id WHERE r.fact_id='review.positive'`).first();
  assert.equal(savedRow?.key_id, key.key_id);

  const pending = await proposeProposal('review.expired');
  const rejectable = await proposeProposal('review.reject.blocked');
  time += 5 * 60 * 1000;
  for (let i = 0; i < 3; i++) assert.equal((await review.get('/')).status, 200);
  time += 6 * 60 * 1000;
  const expiredPage = await (await review.get('/')).text();
  assert.match(expiredPage, /Read-only session/);
  assert.match(expiredPage, /SESSION_EXPIRED/);
  assert.equal(first.session.status().status, 'locked');
  const before = await snapshot();
  const blocked = await review.post('/approve', { collection: 'shared', proposal_id: pending.proposal_id, expected_digest: pending.digest }, { csrf });
  assert.equal(blocked.status, 303);
  assert.match(messageOf(blocked), /Signing is locked or unavailable for this session \(SESSION_EXPIRED\)/);
  const blockedReject = await review.post('/reject', { collection: 'shared', proposal_id: rejectable.proposal_id }, { csrf });
  assert.equal(blockedReject.status, 303);
  assert.match(messageOf(blockedReject), /SESSION_EXPIRED/);
  assert.equal(await snapshot(), before, 'no proposal or fact changed after expiry');
  assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(pending.proposal_id).first()).status, 'pending');
  assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(rejectable.proposal_id).first()).status, 'pending');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE id='review.expired'").first()).n, 0);

  // Explicit lock protected by CSRF; immediate, read-only, no reopen for unencrypted key.
  const second = await unlock(keysDir, () => time);
  const review2 = await reviewClient(second, keysDir);
  const page2 = await (await review2.get('/')).text();
  const csrf2 = hiddenVal(page2, 'csrf');
  assert.equal((await review2.post('/lock', {}, { csrf: 'wrong' })).status, 403);
  assert.equal(second.session.status().status, 'unlocked');
  const lockRes = await review2.post('/lock', {}, { csrf: csrf2 });
  assert.equal(lockRes.status, 303);
  assert.match(messageOf(lockRes), /Signing locked/);
  assert.equal(second.session.status().status, 'locked');
  assert.equal(second.session.status().code, 'SESSION_LOCKED');
  assert.equal(second.session.status().reason, 'explicit');
  assert.match(await (await review2.get('/')).text(), /Read-only session/);
  const beforeLock = await snapshot();
  const blocked2 = await review2.post('/approve', { collection: 'shared', proposal_id: pending.proposal_id, expected_digest: pending.digest }, { csrf: csrf2 });
  assert.match(messageOf(blocked2), /SESSION_LOCKED/);
  const blockedReject2 = await review2.post('/reject', { collection: 'shared', proposal_id: rejectable.proposal_id }, { csrf: csrf2 });
  assert.match(messageOf(blockedReject2), /SESSION_LOCKED/);
  assert.equal(await snapshot(), beforeLock, 'explicit lock prevents writes even with an unencrypted key');
  await assert.rejects(resolveSigner(db, { keysDir, owner: LOCAL_OWNER, session: second.session }), error => error.code === 'SESSION_LOCKED');
});

test('session close/SIGINT path releases signer references; external signer has no passphrase session; invalid CLI config refused', async () => {
  // HTTP web servers dispose the managed session on close (the same close handler is used for SIGINT).
  const keysDir = join(dir, 'keys');
  await createLocalKey(db, { keysDir, label: 'fictional close key' });
  let time = 1_900_000_000_000;
  const studioSession = await unlock(keysDir, () => time);
  const studioServer = await startStudioServer(db, { explicitCollections: ['shared'], collections: ['shared'], openBrowser: false, handleSigint: false, log: () => {},
    keysDir, signer: studioSession.signer, session: studioSession.session });
  try {
    const open = await fetch(studioServer.openUrl, { redirect: 'manual' });
    assert.equal(open.status, 303);
  } finally { await studioServer.close(); }
  assert.equal(studioSession.session.status().status, 'locked');
  assert.equal(studioSession.session.status().reason, 'closed');

  const reviewSession = await unlock(keysDir, () => time);
  const originalLog = console.log;
  let printed = '';
  console.log = (...args) => { printed += args.join(' ') + '\n'; };
  let running;
  try {
    running = startLocalWebReview(db, { collections: ['shared'], openBrowser: false, idleMs: 60_000, keysDir, signer: reviewSession.signer, session: reviewSession.session });
    let openUrl = null;
    for (let i = 0; i < 200 && !openUrl; i++) {
      openUrl = /http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+/.exec(printed)?.[0] ?? null;
      if (!openUrl) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(openUrl, printed);
    const open = await fetch(openUrl, { redirect: 'manual' });
    assert.equal(open.status, 303);
    const cookie = open.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(openUrl.replace(/\/open\/.*/, '/'), { headers: { cookie } })).text();
    const csrf = hiddenVal(html, 'csrf');
    const closed = await fetch(openUrl.replace(/\/open\/.*/, '/close'), { method: 'POST', headers: { cookie, origin: new URL(openUrl).origin, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ csrf }) });
    assert.equal(closed.status, 200);
    await running;
  } finally {
    console.log = originalLog;
    if (running) await Promise.race([running, new Promise(resolve => setTimeout(resolve, 200))]);
  }
  assert.equal(reviewSession.session.status().status, 'locked');
  assert.equal(reviewSession.session.status().reason, 'closed');

  // Hardware/external signers have no passphrase-unlocked session: they are not wrapped or timed.
  const extDir = join(dir, 'external-keys');
  const pair = await generateOwnerKeyPair();
  await registerExternalSignerKey(db, { keysDir: extDir, key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional external', command: '/usr/bin/false' });
  const externalResult = await resolveSessionSigner(db, { keysDir: extDir, owner: LOCAL_OWNER, now: () => time });
  assert.equal(externalResult.status, 'unlocked');
  assert.equal(externalResult.session, null, 'external/hardware signer has no session timeout');
  assert.equal(externalResult.signer.external, true);

  // CLI inactivity configuration is bounded 1..60 and rejected before opening anything.
  const env = { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home') };
  delete env.SHARED_MEMORY_KEY_PASSPHRASE;
  for (const bad of ['0', '61', 'abc']) {
    const res = spawnSync(process.execPath, ['--experimental-sqlite', CLI, '--db', join(dir, 'never.db'), 'ui', '--session-idle-minutes', bad], { encoding: 'utf8', env });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /--session-idle-minutes must be an integer from 1 to 60/);
  }
});

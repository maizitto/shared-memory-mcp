/** Trust Center HTTP tests: lightweight summary, explicit read-only full verify, grants, XSS, revocations and invariants. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { studio, assertNoRawXss, XSS, ORIGIN } from './studio-testkit.mjs';
import * as trust from '../../local/studio/pages/trust.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import * as start from '../../local/studio/pages/start.mjs';
import * as settings from '../../local/studio/pages/settings.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import { createStudioApp } from '../../local/studio-server.mjs';
import { saveFactDirect, deleteFactDirect, purgeFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey, revokeLocalKey } from '../../local/keys.mjs';
import { recordSigningFailure } from '../../local/signing-trace.mjs';
import { trustCenterModel } from '../../local/studio/read-model.mjs';
import { approveAndWrite, proposeFact } from '../../src/memory/ledger.mjs';

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
let t;
beforeEach(async () => { t = await studio({ pages: [trust] }); });
afterEach(async () => { await t?.cleanup(); t = null; });

const save = (db, id, content, extra = {}, options = {}, principal = owner) =>
  saveFactDirect(db, principal, { collection: 'shared', fact_id: id, content, expected_version: 0, source: 'fictional fixture', ...extra }, options);

async function snapshotAll(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;
  const out = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()).results;
  return JSON.stringify(out);
}

const postureOf = html => /<span id="trust-posture">([\s\S]*?)<\/span><\/div>/.exec(html)?.[1] ?? '';

test('only automatic owner audit views discover historical collections; purge events differ from redacted receipts', async () => {
  const keysDir = join(t.dir, 'keys');
  await createLocalKey(t.db, { keysDir, label: 'fictional history key' });
  const retired = ownerPrincipal({ collections: ['shared', 'archive-deleted', 'archive-purged'] });
  await save(t.db, 'current.fixture', 'Fictional current fact.', {}, { keysDir }, retired);
  await save(t.db, 'deleted.fixture', 'Fictional deleted fact.', { collection: 'archive-deleted' }, { keysDir }, retired);
  await deleteFactDirect(t.db, retired, { collection: 'archive-deleted', fact_id: 'deleted.fixture', expected_version: 1 }, { keysDir });
  for (const [id, versions] of [['old.alpha', 3], ['old.beta', 2]]) {
    for (let n = 0; n < versions; n++) {
      await save(t.db, id, `Fictional erased text ${n}.`, { collection: 'archive-purged', expected_version: n }, { keysDir }, retired);
    }
    await purgeFactDirect(t.db, retired, { collection: 'archive-purged', fact_id: id, expected_version: versions, confirm: 'permanent' }, { keysDir });
  }
  const foreign = { ...retired, owner_id: 'other-fictional-owner', collections: ['foreign-archive'] };
  for (const [operation, expected_version] of [['put', 0], ['delete', 1]]) {
    const proposal = await proposeFact(t.db, { ...foreign, scopes: ['memory:write'] }, {
      collection: 'foreign-archive', operation, fact_id: 'foreign.fact', expected_version,
      ...(operation === 'put' && { content: 'Fictional other owner.', source: 'fixture' })
    });
    await approveAndWrite(t.db, foreign, { collection: 'foreign-archive', items: [{ proposal_id: proposal.proposal_id, expected_digest: proposal.digest }] });
  }
  assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_receipts WHERE owner_id=? AND collection_id=?')
    .bind(foreign.owner_id, 'foreign-archive').first()).n, 2);
  const before = await snapshotAll(t.db);
  async function session(options) {
    const app = createStudioApp(t.db, { origin: ORIGIN, mountPages: [trust, overview, start, settings, inspector], ...options });
    const boot = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
    const cookie = boot.headers.get('set-cookie').split(';')[0];
    return (path, fields) => app(new Request(ORIGIN + path, fields ? {
      method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: app.csrf, ...fields })
    } : { headers: { cookie } }));
  }
  const auto = await session({});
  const html = await (await auto('/trust/verify', {})).text();
  assert.match(html, /archive-deleted/);
  assert.match(html, /archive-purged/);
  assert.match(html, /Verified redacted receipts<\/dt><dd><span class="mono">5<\/span>/);
  assert.match(html, /Verified purge events<\/dt><dd><span class="mono">2<\/span>/);
  assert.doesNotMatch(html, /foreign-archive|old\.alpha|old\.beta|Fictional erased text/);
  const dashboard = await (await auto('/')).text();
  assert.match(dashboard, /History scope: shared, archive-deleted, archive-purged/);
  assert.match(dashboard, /5 verified redacted receipts, 2 verified purge events/);
  assert.doesNotMatch(dashboard, /foreign-archive|Fictional erased text|library\?collection=archive-/);
  for (const path of ['/start', '/settings', '/inspector']) {
    assert.doesNotMatch(await (await auto(path)).text(), /archive-deleted|archive-purged/, path);
  }
  const request = { collection: 'archive-purged', mode: 'lexical', q: 'fictional' };
  assert.equal((await auto('/inspector', request)).status, 403);
  assert.equal((await t.call('list_facts', { collection: 'archive-purged' })).error, 'FORBIDDEN');
  for (const options of [{ explicitCollections: ['shared'] }, { demo: true }]) {
    const narrow = await session(options);
    for (const [path, fields] of [['/trust/verify', {}], ['/']]) {
      assert.doesNotMatch(await (await narrow(path, fields)).text(), /archive-deleted|archive-purged|foreign-archive/);
    }
  }
  assert.equal(await snapshotAll(t.db), before);
});

test('a signed purge with only unsigned prior receipts is partial, not wholly unsigned', async () => {
  await save(t.db, 'unsigned.then.purged', 'Fictional data for an unsigned receipt.');
  const keysDir = join(t.dir, 'keys');
  await createLocalKey(t.db, { keysDir, label: 'fictional purge event key' });
  await purgeFactDirect(t.db, owner, { collection: 'shared', fact_id: 'unsigned.then.purged', expected_version: 1, confirm: 'permanent' }, { keysDir });
  const html = await (await t.post('/trust/verify')).text();
  assert.match(postureOf(html), />partial</);
  assert.match(html, /Verified redacted receipts<\/dt><dd><span class="mono">0<\/span>/);
  assert.match(html, /Verified purge events<\/dt><dd><span class="mono">1<\/span>/);
  assert.match(html, /Unsigned events reported by verifier<\/dt><dd><span class="mono">1<\/span>/);
});

test('Trust separates key identity pins, sequence cutoffs and the signer-declared time of legacy revocations', async () => {
  const keysDir = join(t.dir, 'keys');
  const legacy = await createLocalKey(t.db, { keysDir, label: 'fictional legacy time key' });
  const sequence = await createLocalKey(t.db, { keysDir, label: 'fictional sequence key' });
  // Represent an existing legacy-time record: no native sequence marker or threshold.
  await t.db.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=? WHERE owner_id=? AND key_id=?')
    .bind(Date.now(), owner.owner_id, legacy.key_id).run();
  await revokeLocalKey(t.db, { keysDir, keyId: sequence.key_id, principal: owner });
  const before = await snapshotAll(t.db);
  const res = await t.get('/trust');
  assert.equal(res.status, 200);
  const html = await res.text();
  const keyRow = label => html.match(/<tr>[\s\S]*?<\/tr>/g).find(row => row.includes(label));
  const legacyRow = keyRow('fictional legacy time key'), sequenceRow = keyRow('fictional sequence key');
  assert.match(legacyRow, /revoked \(legacy time\)/);
  assert.match(legacyRow, /signing time declared by the signer, not an independently verified timestamp/);
  assert.match(legacyRow, /no sequence thresholds recorded/);
  assert.match(sequenceRow, /revoked \(sequence\)/);
  assert.match(sequenceRow, /captured cutoff and chain hash per collection/);
  assert.match(sequenceRow, /cutoff seq/);
  assert.match(html, /A pin confirms key identity, not a revocation cutoff or signing time/);
  assert.match(html, /Anchors: not checked/);
  assert.match(legacyRow, /Studio does not consume local anchors/);
  assert.match(sequenceRow, /Studio does not consume local anchors/);
  assert.equal(await snapshotAll(t.db), before);
});

test('GET is a lightweight not-checked summary; POST full verify is CSRF-protected, no-store, read-only and reports unsigned', async () => {
  await save(t.db, 'trust.one', 'Fictional trust fact.');
  const before = await snapshotAll(t.db);
  const unauth = await t.app(new Request(`${ORIGIN}/trust`));
  assert.equal(unauth.status, 403);
  const get = await t.get('/trust');
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  const html = await get.text();
  assert.match(html, /aria-current="page">Trust/);
  assert.match(html, /<h1>Trust Center<\/h1>/);
  assert.match(html, /Effective attestation mode<\/dt><dd><span class="mono">off<\/span>/);
  assert.match(html, /<span id="trust-posture"><span class="status-pill pill-stale">not checked<\/span>/);
  assert.doesNotMatch(postureOf(html), /verified|pill-current/);
  assert.match(html, /Chain: not checked/);
  assert.match(html, /signatures not checked in this summary/);
  assert.match(html, /Unsigned: intentional --unsigned<\/dt><dd><span class="mono">0<\/span>/);
  assert.match(html, /Unsigned: observed signing failure<\/dt><dd><span class="mono">0<\/span>/);
  assert.match(html, /Unsigned: legacy \/ unknown<\/dt><dd><span class="mono">1<\/span>/);
  assert.match(html, /<form method="post" action="\/trust\/verify"><input type="hidden" name="csrf" value="[^"]+"/);
  assert.match(html, /Anchors: not checked\.<\/strong>/);
  assert.match(html, /<details class="about-view"><summary>About verification<\/summary>[\s\S]*CSRF-protected POST with <span class="mono">no-store<\/span>/);
  assert.match(html, /<details class="about-view"><summary>About anchors<\/summary>[\s\S]*shared-memory keys anchor-status/);
  assert.match(html, /shared-memory verify/);
  assert.match(html, /backup-verifiable-encrypted/);
  assert.match(html, /standalone macOS app does not install a CLI or Node on your PATH/);
  assert.match(html, /shared-memory<\/span> commands require a separately available local CLI/);
  assert.match(html, /source checkout or extracted npm package root with Node available separately/);
  assert.match(html, /not included in the standalone macOS app/);
  assert.match(html, /D1 backup commands: source checkout only/);
  assert.match(html, /does not create, schedule, inspect or verify backups/);
  assert.equal(await snapshotAll(t.db), before);
  assert.equal((await t.post('/trust/verify', {}, { csrf: 'bad' })).status, 403);
  assert.equal((await t.post('/trust/verify', {}, { headers: { origin: 'http://127.0.0.1:1' } })).status, 403);
  const beforePost = await snapshotAll(t.db);
  const res = await t.post('/trust/verify', {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const verifiedHtml = await res.text();
  assert.match(verifiedHtml, /completed on this request/);
  assert.match(verifiedHtml, /Chain status<\/dt><dd><span class="status-pill pill-stale">unsigned<\/span>/);
  assert.match(verifiedHtml, /UNSIGNED_RECEIPT/);
  assert.match(postureOf(verifiedHtml), /pill-pending">partial/);
  assert.doesNotMatch(postureOf(verifiedHtml), /verified|pill-current/);
  assert.equal(await snapshotAll(t.db), beforePost);
});

test('signed facts are reported only as not checked on GET and verified only after explicit full verification', async () => {
  const s = await studio({ pages: [trust] });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional trust key' });
    await save(s.db, 'signed.clean', 'Fictional signed clean fact.', {}, { keysDir });
    const summary = await (await s.get('/trust')).text();
    assert.match(summary, /Effective attestation mode<\/dt><dd><span class="mono">advisory<\/span>/);
    assert.match(postureOf(summary), /not checked/);
    assert.doesNotMatch(postureOf(summary), />verified</);
    assert.match(summary, /Signed events \(signatures not checked in this summary\)<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(summary, /Unsigned events<\/dt><dd><span class="mono">0<\/span>/);
    assert.match(summary, /fictional trust key/);
    assert.match(summary, /[0-9a-f]{64}/, 'public key fingerprint is shown');
    const before = await snapshotAll(s.db);
    const result = await s.post('/trust/verify', {});
    assert.equal(result.status, 200);
    const html = await result.text();
    assert.match(postureOf(html), /pill-current">verified/);
    assert.match(html, /Chain status<\/dt><dd><span class="status-pill pill-current">verified<\/span>/);
    assert.match(html, /Verified receipts<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(html, /No verification issue codes were reported/);
    assert.equal(await snapshotAll(s.db), before);
  } finally { await s.cleanup(); }
});

test('partial history, tampering and conflicts never produce a globally verified state', async () => {
  const s = await studio({ pages: [trust] });
  try {
    const keysDir = join(s.dir, 'keys');
    const key = await createLocalKey(s.db, { keysDir, label: 'fictional partial key' });
    await save(s.db, 'signed.ok', 'Fictional signed fact.', {}, { keysDir });
    await save(s.db, 'unsigned.one', 'Fictional unsigned fact.');
    await save(s.db, 'base.conf', 'Conflict base option.', {}, { keysDir });
    await save(s.db, 'other.conf', 'Conflict other option.', { links: [{ target_id: 'base.conf', type: 'contradicts' }] }, { keysDir });
    const partial = await s.post('/trust/verify', {});
    assert.equal(partial.status, 200);
    const partialHtml = await partial.text();
    assert.match(postureOf(partialHtml), /pill-pending">partial/);
    assert.doesNotMatch(postureOf(partialHtml), />verified</);
    assert.match(partialHtml, /Explicit conflicts \(2\)/);
    assert.match(partialHtml, /contradicts \(outgoing\): <a href="\/library\/fact\/shared\/base\.conf">base\.conf<\/a>/);
    assert.match(partialHtml, /contradicts \(incoming\): <a href="\/library\/fact\/shared\/other\.conf">other\.conf<\/a>/);
    assert.match(partialHtml, /UNSIGNED_RECEIPT/);
    assert.match(partialHtml, /Effective attestation mode<\/dt><dd><span class="mono">advisory<\/span>/);
    const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'signed.ok').first();
    const payload = JSON.parse(row.payload_json);
    payload.content = 'Tampered signed fact.';
    await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'signed.ok').run();
    const tampered = await s.post('/trust/verify', {});
    const tamperedHtml = await tampered.text();
    assert.match(postureOf(tamperedHtml), /pill-danger">tampered/);
    assert.doesNotMatch(postureOf(tamperedHtml), />verified</);
    assert.equal(key.key_id.includes('k-'), true);
  } finally { await s.cleanup(); }
});

test('reduced grant hides foreign collections and thresholds; unsigned breakdown, revocation and XSS are real and escaped', async () => {
  const s = await studio({ pages: [trust], collections: ['shared'] });
  try {
    const keysDir = join(s.dir, 'keys');
    const key = await createLocalKey(s.db, { keysDir, label: XSS });
    await save(s.db, 'signed.history', 'Fictional signed before revoke.', {}, { keysDir });
    await saveFactDirect(s.db, owner, { collection: 'aurora', fact_id: 'aurora.signed', content: 'Fictional aurora signed.', expected_version: 0, source: 'fixture' }, { keysDir });
    await save(s.db, 'voluntary.one', 'Fictional voluntary unsigned.', {}, {}, { ...owner, subject: 'local-owner:unsigned' });
    await save(s.db, 'unknown.one', 'Fictional unknown unsigned.');
    await save(s.db, 'observed.one', 'Fictional observed failure unsigned.');
    const receipt = await s.db.prepare("SELECT request_id FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'observed.one').first();
    assert.equal(await recordSigningFailure(s.db, { owner_id: owner.owner_id, collection_id: 'shared', kind: 'receipt', reference: receipt.request_id, reason_code: 'SIGNER_FAILED' }), true);
    await saveFactDirect(s.db, owner, { collection: 'aurora', fact_id: 'aurora.secret', content: 'Fictional aurora secret should stay hidden.', expected_version: 0, source: 'fixture' });
    const revoked = await revokeLocalKey(s.db, { keysDir, keyId: key.key_id, principal: owner });
    assert.equal(revoked.revocation_mode, 'sequence');
    const sharedThreshold = revoked.thresholds.find(x => x.collection_id === 'shared');
    const auroraThreshold = revoked.thresholds.find(x => x.collection_id === 'aurora');
    assert.ok(sharedThreshold && auroraThreshold, 'fixture has thresholds for two collections');
    const before = await snapshotAll(s.db);
    const get = await s.get('/trust');
    assert.equal(get.status, 200);
    const html = await get.text();
    assertNoRawXss(assert, html);
    assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
    assert.match(html, /Unsigned: intentional --unsigned<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(html, /Unsigned: observed signing failure<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(html, /Unsigned: legacy \/ unknown<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(html, /revoked \(sequence\)/);
    assert.ok(html.includes(`shared</span>: cutoff seq <span class="mono">${sharedThreshold.cutoff_seq}</span>, hash <span class="mono">${sharedThreshold.cutoff_hash}</span>`), 'authorized collection threshold is shown');
    assert.doesNotMatch(html, /threshold\(s\) for collections outside|omitted|outside this session's grants/i);
    assert.doesNotMatch(html, /aurora/);
    assert.notEqual(auroraThreshold.cutoff_hash, sharedThreshold.cutoff_hash);
    assert.ok(!html.includes(auroraThreshold.cutoff_hash), 'foreign threshold hash is not shown');
    assert.ok(!html.includes(auroraThreshold.collection_id), 'foreign collection id is not shown');
    assert.doesNotMatch(html, /Fictional aurora secret/);
    assert.match(html, /pill-danger">revoked/);
    assert.match(html, /<th scope="col">Local state<\/th>/);
    assert.match(html, /keystore not read/);
    assert.match(html, /local keystore\/signer state is explicitly <strong>not checked<\/strong>/);
    assert.match(html, /Anchor<\/th>[\s\S]*?not checked/);
    assert.doesNotMatch(html, /private_jwk|local private key|unencrypted|external descriptor|passphrase-protected/);
    assert.doesNotMatch(html, new RegExp(s.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'keystore path is not rendered');
    assert.equal(await snapshotAll(s.db), before);
    const verified = await s.post('/trust/verify', {});
    assert.equal(verified.status, 200);
    const verifiedHtml = await verified.text();
    assertNoRawXss(assert, verifiedHtml);
    assert.match(postureOf(verifiedHtml), /pill-pending">partial/);
    assert.doesNotMatch(postureOf(verifiedHtml), />verified</);
    assert.match(verifiedHtml, /Verified receipts<\/dt><dd><span class="mono">1<\/span>/);
    assert.match(verifiedHtml, /UNSIGNED_RECEIPT/);
    assert.equal(await snapshotAll(s.db), before);
  } finally { await s.cleanup(); }
});

test('tampered chain stays tampered when unsigned counts are unavailable; Trust model has no keystore-derived key fields', async () => {
  const s = await studio({ pages: [trust] });
  try {
    const keysDir = join(s.dir, 'keys');
    const key = await createLocalKey(s.db, { keysDir, label: 'fictional tamper count key' });
    await save(s.db, 'signed.tamper', 'Fictional signed tamper fact.', {}, { keysDir });
    const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'signed.tamper').first();
    const payload = JSON.parse(row.payload_json);
    payload.content = 'Fictional tampered content.';
    await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'signed.tamper').run();
    const failingCounts = new Proxy(s.db, {
      get(target, prop) {
        if (prop === 'prepare') return (sql, ...rest) => {
          if (String(sql).includes('SELECT COUNT(*) AS n FROM memory_receipts WHERE owner_id=? AND collection_id=?')) {
            return { bind: () => ({ first: async () => { throw new Error('counts unavailable'); } }) };
          }
          return target.prepare(sql, ...rest);
        };
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const model = await trustCenterModel(failingCounts, owner, { attestationMode: 'advisory', verify: true });
    assert.equal(model.reports.find(r => r.collection === 'shared').counts, null);
    assert.equal(model.posture.key, 'tampered');
    assert.equal(model.posture.kind, 'danger');
    assert.match(model.posture.reason, /does not match its signed records/);
    const entry = model.keys.find(k => k.key_id === key.key_id);
    assert.equal(entry.local_state, 'not_checked');
    assert.equal(entry.revocation_mode, 'none');
    for (const field of ['active', 'has_local_private_key', 'encrypted', 'external', 'omitted_thresholds', 'provider']) {
      assert.equal(Object.hasOwn(entry, field), false, field);
    }
  } finally { await s.cleanup(); }
});

test('Trust Center POST verify stays read-only-safe when the signer session is locked', async () => {
  const s = await studio({ pages: [trust], session: {
    status: () => ({ status: 'locked', code: 'SESSION_EXPIRED' }),
    assertActive() { throw new Error('SESSION_EXPIRED'); },
    dispose() {}
  } });
  try {
    await save(s.db, 'locked.trust', 'Fictional locked-session fact.');
    const before = await snapshotAll(s.db);
    const res = await s.post('/trust/verify', {});
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Read-only session/);
    assert.equal(await snapshotAll(s.db), before);
  } finally { await s.cleanup(); }
});

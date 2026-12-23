/** Overview page: counts, empty state, escaping, links, no writes. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { studio, afterPointReceipt, assertNoRawXss, XSS, ORIGIN } from './studio-testkit.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import { saveFactDirect, deleteFactDirect, purgeFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { createStudioApp } from '../../local/studio-server.mjs';
import { overviewModel } from '../../local/studio/read-model.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { revokeOwnerKey } from '../../src/memory/attestation.mjs';

let t;
beforeEach(async () => { t = await studio({ pages: [overview] }); });
afterEach(async () => { await t.cleanup(); });

async function snapshotAll(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;
  const out = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()).results;
  return JSON.stringify(out);
}

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });

/** Wrap a local DB so the first full-verification batch mutates after the verification snapshot was read. */
function mutationDuringVerify(db, mutate) {
  let fired = false;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === 'batch') return async (...args) => {
        const out = await target.batch(...args);
        if (!fired) { fired = true; await mutate(); }
        return out;
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { db: wrapped, fired: () => fired };
}

async function appFor(db, options = {}) {
  const app = createStudioApp(db, { origin: ORIGIN, explicitCollections: ['shared', 'aurora'], mountPages: [overview], ...options });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  return app(new Request(`${ORIGIN}/`, { headers: { cookie } }));
}

test('empty file shows no-data states and is not reported healthy', async () => {
  const res = await t.get('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Nothing here yet/);
  assert.match(html, /<main id="main"/);
  assert.match(html, /aria-current="page">Overview/);
  assert.match(html, /Local only\./);
  assert.match(html, /<dt>Facts<\/dt><dd>0/);
  assert.match(html, /Needs attention/);
  assert.match(html, /This is not an all-clear/);
  assert.match(html, /<h2 id="trust-h">Ledger integrity<\/h2>/);
  assert.match(html, /pill-stale">no data<\/span>/);
  assert.match(html, /No signed receipt or purge events are recorded yet/);
  assert.match(html, /No facts to check yet\./);
  assert.match(html, /Trust signals \(separate from chain outcome\)/);
  assert.doesNotMatch(html, /Nothing is broken|status-pill[^"]*">verified/);
  const integrity = /<section class="panel" aria-labelledby="trust-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.match(integrity, /<h3 id="chain-h">Chain outcome<\/h3>/);
  assert.match(integrity, /<h3 id="trust-signals-h">Trust signals \(separate from chain outcome\)<\/h3>/);
  assert.match(integrity, /<details class="about-view"><summary>About ledger integrity<\/summary>/);
  assert.equal([...integrity.matchAll(/<details\b[^>]*class="about-view"/g)].length, 1, 'single closed about-view disclosure in Ledger integrity');
  assert.doesNotMatch(integrity, /<details[^>]*\bopen\b/);
  assert.equal([...integrity.matchAll(/href="\/trust"/g)].length, 1, 'single Trust Center link in Ledger integrity panel');
  const goTo = /<section aria-labelledby="go-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.deepEqual([...goTo.matchAll(/<a href="([^"]+)"/g)].map(m => m[1]), ['/start', '/inbox', '/library']);
  for (const href of ['/start', '/library', '/inbox', '/health', '/activity', '/context', '/inspector', '/trust', '/settings', '/settings/import']) assert.ok(html.includes(`href="${href}"`), href);
});

test('counts come from the database: facts, waiting, blocked and health', async () => {
  const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'a.one', content: 'Router password rotation happens every 90 days.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'a.two', content: 'Router password rotation happens every 30 days.', expected_version: 0 });
  await saveFactDirect(t.db, owner, { collection: 'aurora', fact_id: 'b.one', content: 'Aurora fact', expected_version: 0 });
  await t.propose('p.new', 'Waiting proposal');
  const stale = await t.propose('p.stale', 'Stale base', { expected_version: 0 });
  await t.propose('a.one', 'Competing change', { expected_version: 4 });
  void stale;
  const html = await (await t.get('/')).text();
  assert.match(html, /<dt>Facts<\/dt><dd>3<small class="muted"> \/ 400<\/small>/);
  assert.match(html, /<dt>Waiting proposals<\/dt><dd>3<\/dd>/);
  assert.match(html, /<dt>Cannot apply<\/dt><dd>1<\/dd>/);
  assert.match(html, /1 possible conflict/);
  assert.doesNotMatch(html, /Nothing here yet/);
  assert.doesNotMatch(html, /aria-labelledby="go-h"/, 'Go to grid is hidden on non-empty Overview');
  assert.match(html, /<p class="small"><a href="\/start">Getting started<\/a><\/p>/, 'single small link to Getting started remains reachable');
  assert.match(html, /<th scope="row"><a href="\/library\?collection=shared">shared<\/a><\/th><td>2 of 200<\/td>/);
  assert.match(html, /<th scope="row"><a href="\/library\?collection=aurora">aurora<\/a><\/th><td>1 of 200<\/td>/);
  assert.match(html, /Database<\/dt><dd class="mono"|Database<\/dt><dd><span class="mono">/);
});

test('populated dashboard prioritizes attention, limits recent eligible facts, hides deleted/expired/foreign and stays read-only', async () => {
  const t2 = await studio({ pages: [overview], collections: ['shared'] });
  try {
    const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'visible.fact', content: 'Visible current fictional fact.', expected_version: 0, source: 'fixture' });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'conflict.a', content: 'Router password rotation happens every 90 days.', expected_version: 0 });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'conflict.b', content: 'Router password rotation happens every 30 days.', expected_version: 0, links: [{ target_id: 'conflict.a', type: 'contradicts' }] });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'expired.secret', content: 'Expired secret word.', expected_version: 0, valid_from: '2019-01-01', expires_at: '2020-01-01' });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'future.secret', content: 'Future secret word.', expected_version: 0, valid_from: '2099-01-01' });
    await saveFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'deleted.secret', content: 'Deleted secret word.', expected_version: 0 });
    await deleteFactDirect(t2.db, owner, { collection: 'shared', fact_id: 'deleted.secret', expected_version: 1 });
    await saveFactDirect(t2.db, owner, { collection: 'aurora', fact_id: 'aurora.secret', content: 'Aurora out of grant word.', expected_version: 0 });
    const pending = await t2.propose('pending.one', 'Pending fictional proposal.');
    await t2.propose('visible.fact', 'Blocked fictional proposal.', { expected_version: 9 });
    assert.equal(pending.status, 'pending');
    const before = await snapshotAll(t2.db);
    const html = await (await t2.get('/')).text();
    assertNoRawXss(assert, html);
    assert.match(html, /Needs attention/);
    assert.match(html, /2<\/span> pending proposals waiting for review/);
    assert.match(html, /1<\/span> proposal cannot apply/);
    assert.match(html, />2<\/span> explicitly contested facts/);
    assert.match(html, /health findings from lexical checks/);
    assert.match(html, /Recent current facts/);
    assert.match(html, /<th scope="col">Fact<\/th><th scope="col">Content \(excerpt\)<\/th><th scope="col">Collection<\/th><th scope="col">Version<\/th><th scope="col">Recorded<\/th>/);
    assert.match(html, /<td><a href="\/library\/fact\/shared\/visible\.fact">visible\.fact<\/a><\/td><td class="cell-text">Visible current fictional fact\.<\/td><td>shared<\/td>/);
    assert.match(html, /visible\.fact/);
    assert.match(html, /conflict\.a/);
    assert.match(html, /conflict\.b/);
    assert.doesNotMatch(html, /pending\.one/, 'pending proposals are not canonical current facts');
    assert.doesNotMatch(html, /deleted\.secret|Deleted secret word|expired\.secret|Expired secret word|future\.secret|Future secret word/);
    assert.doesNotMatch(html, /aurora|aurora\.secret|Aurora out of grant word/);
    assert.match(html, /Derived from eligible current canonical facts/);
    assert.match(html, /not an audit log/);
    assert.equal(await snapshotAll(t2.db), before, 'Overview GET changes nothing');
  } finally { await t2.cleanup(); }
});

test('strict Overview withholds tampered and unsigned facts from recent list and never calls chain outcome trust', async () => {
  const s = await studio({ pages: [overview], attestationMode: 'strict' });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional overview strict key' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.valid', content: 'Strict visible valid fact.', expected_version: 0 }, { keysDir });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.tampered', content: 'Strict tampered secret content.', expected_version: 0 }, { keysDir });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.unsigned', content: 'Strict unsigned secret content.', expected_version: 0 });
    const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'strict.tampered').first();
    const payload = JSON.parse(row.payload_json);
    payload.content = 'Strict tampered modified content.';
    await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'strict.tampered').run();
    const html = await (await s.get('/')).text();
    assert.match(html, /pill-danger">tampered/);
    assert.match(html, /Strict mode:/);
    assert.match(html, /strict\.valid/);
    assert.match(html, /Strict visible valid fact\./);
    assert.doesNotMatch(html, /strict\.tampered|strict\.unsigned|Strict tampered secret content|Strict tampered modified content|Strict unsigned secret content/);
    assert.match(html, /Chain outcome only\./);
    assert.doesNotMatch(html, /Nothing is broken/);
  } finally { await s.cleanup(); }
});

test('incomplete states are explicit: missing attestation data is not checked and partial health is surfaced', async () => {
  const s = await studio({ pages: [overview] });
  try {
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'legacy.fact', content: 'Legacy fictional fact without attestation tables.', expected_version: 0 });
    for (const table of ['memory_receipt_attestations', 'memory_purge_attestations', 'memory_attestation_keys']) s.db.raw.exec(`DROP TABLE IF EXISTS ${table}`);
    const html = await (await s.get('/')).text();
    assert.match(html, /needs attention|Needs attention/i);
    assert.match(html, /pill-stale">not checked<\/span>/);
    assert.match(html, /Unknown is not reported as unsigned or as a healthy state|not reported as unsigned/);
    const legacyIntegrity = /<section class="panel" aria-labelledby="trust-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    assert.match(legacyIntegrity.split('<details')[0], /Unknown is not reported as unsigned or as a healthy state/, 'not-checked state stays visible outside details');
    assert.doesNotMatch(html, /status-pill[^"]*">verified/);
    assert.doesNotMatch(html, /Nothing is broken/);
  } finally { await s.cleanup(); }

  const partial = await studio({ pages: [overview] });
  try {
    const insertV = partial.db.raw.prepare('INSERT INTO memory_versions(owner_id,collection_id,fact_id,version,operation,payload_json,actor,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?)');
    const insertF = partial.db.raw.prepare('INSERT INTO memory_facts(owner_id,collection_id,id,version,deleted,indexed_version,indexed_fingerprint,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)');
    partial.db.raw.exec('BEGIN');
    for (let i = 0; i < 1001; i++) {
      const id = `overview.partial.${String(i).padStart(4, '0')}`;
      const payload = JSON.stringify({ collection: 'shared', request_id: `req-${i}`, fact_id: id, operation: 'put', expected_version: 0, content: 'identical weekly overview partial text', source: 'fixture', observed_at: '2020-01-01T00:00:00.000Z', valid_from: '2020-01-01T00:00:00.000Z', expires_at: null });
      insertV.run('local-owner', 'shared', id, 1, 'put', payload, 'actor', 1);
      insertF.run('local-owner', 'shared', id, 1, 0, 0, null, 1);
    }
    partial.db.raw.exec('COMMIT');
    const html = await (await partial.get('/')).text();
    assert.match(html, /partial/);
    assert.match(html, /relation analysis is incomplete in 1 collection/);
    assert.match(html, /Partial relation analysis\./);
    assert.match(html, /Needs attention/);
    assert.match(html, /relation analysis is incomplete in 1 collection/);
    assert.doesNotMatch(html, /No findings with the default settings/);
    assert.doesNotMatch(html, /Nothing is broken/);
  } finally { await partial.cleanup(); }
});

test('last write is limited to authorized collections and is absent when none are authorized', async () => {
  const s = await studio({ pages: [overview], collections: ['shared'] });
  try {
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'lw.shared', content: 'Authorized shared fact.', expected_version: 0 });
    await saveFactDirect(s.db, owner, { collection: 'aurora', fact_id: 'lw.aurora', content: 'Foreign aurora fact.', expected_version: 0 });
    await s.db.prepare("UPDATE memory_receipts SET committed_at_ms=? WHERE collection_id='shared'").bind(1000).run();
    await s.db.prepare("UPDATE memory_receipts SET committed_at_ms=? WHERE collection_id='aurora'").bind(9_999_999_999_999).run();
    const html = await (await s.get('/')).text();
    assert.match(html, new RegExp(new Date(1000).toISOString()));
    assert.doesNotMatch(html, new RegExp(new Date(9_999_999_999_999).toISOString()));
    assert.doesNotMatch(html, /lw\.aurora|Foreign aurora fact/);
    const noRead = { owner_id: 'local-owner', subject: 'owner:review', scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export'], collections: [] };
    const model = await overviewModel(s.db, noRead, {});
    assert.equal(model.recentHint.last_write_utc, null);
    assert.deepEqual(model.collections, []);
  } finally { await s.cleanup(); }
});

test('mutation during verification: recent candidates are canonically rechecked with current time and stale ones are withheld', async () => {
  const cases = [
    { name: 'update', apply: s => saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.target', expected_version: 1, content: 'Updated secret content.', source: 'fixture' }) },
    { name: 'delete', apply: s => deleteFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.target', expected_version: 1 }) },
    { name: 'purge', apply: s => purgeFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.target', expected_version: 1, confirm: 'permanent' }) },
    { name: 'expire', apply: s => saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.target', expected_version: 1, content: 'Recent target original content.', source: 'fixture', valid_from: '2019-01-01', expires_at: '2020-01-01' }) },
    { name: 'tamper-same-version', apply: async s => {
      const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'recent.target').first();
      const payload = JSON.parse(row.payload_json);
      payload.content = 'Tampered same version content.';
      await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'recent.target').run();
    } }
  ];
  for (const item of cases) {
    const s = await studio({ pages: [overview] });
    try {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.keep', content: 'Recent keep content.', expected_version: 0 });
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'recent.target', content: 'Recent target original content.', expected_version: 0 });
      await s.db.prepare("UPDATE memory_versions SET recorded_at_ms=1000 WHERE fact_id='recent.keep'").run();
      await s.db.prepare("UPDATE memory_versions SET recorded_at_ms=2000 WHERE fact_id='recent.target'").run();
      const wrapped = mutationDuringVerify(s.db, () => item.apply(s));
      const res = await appFor(wrapped.db);
      assert.equal(res.status, 200, item.name);
      const html = await res.text();
      assert.equal(wrapped.fired(), true, item.name);
      assert.match(html, /recent\.keep/, item.name);
      assert.match(html, /Recent keep content\./, item.name);
      assert.doesNotMatch(html, /recent\.target|Recent target original content|Updated secret content|Tampered same version content/, item.name);
    } finally { await s.cleanup(); }
  }
});

test('strict Overview re-verifies receipt coverage for the current payload after verification awaits', async () => {
  const s = await studio({ pages: [overview], attestationMode: 'strict' });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional overview strict mutation key' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.keep', content: 'Strict keep valid content.', expected_version: 0 }, { keysDir });
    await new Promise(resolve => setTimeout(resolve, 5));
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'strict.target', content: 'Strict target original content.', expected_version: 0 }, { keysDir });
    const wrapped = mutationDuringVerify(s.db, async () => {
      const row = await s.db.prepare("SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(owner.owner_id, 'shared', 'strict.target').first();
      const payload = JSON.parse(row.payload_json);
      payload.content = 'Strict target forged same version.';
      await s.db.prepare("UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1").bind(JSON.stringify(payload), owner.owner_id, 'shared', 'strict.target').run();
    });
    const res = await appFor(wrapped.db, { attestationMode: 'strict' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal(wrapped.fired(), true);
    assert.match(html, /strict\.keep/);
    assert.match(html, /Strict keep valid content\./);
    assert.doesNotMatch(html, /strict\.target|Strict target original content|Strict target forged same version/);
    assert.match(html, /Strict mode:/);
  } finally { await s.cleanup(); }
});

test('strict Overview fences earlier rows on a second-connection revocation during a later point check', async () => {
  const s = await studio({ pages: [overview] });
  const writer = await openLocalDb(s.db.path);
  try {
    const keysDir = join(s.dir, 'keys');
    const key = await createLocalKey(s.db, { keysDir, label: 'fictional recent fence' });
    for (const id of ['late.a', 'late.b']) {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: id, content: 'Fictional later-verification text.', expected_version: 0 }, { keysDir });
    }
    const wrapped = afterPointReceipt(s.db, 2, () => revokeOwnerKey(writer, owner, { key_id: key.key_id }));
    const res = await appFor(wrapped.db, { attestationMode: 'strict' });
    assert.equal(res.status, 200);
    assert.equal(wrapped.reads(), 2);
    const html = await res.text();
    assert.match(html, /Recent facts withheld: the ledger changed/);
    assert.doesNotMatch(html, /late\.[ab]|Fictional later-verification text/);
  } finally { writer.close(); await s.cleanup(); }
});

test('strict Overview fences a fact expiring during its last verification without a SQLite write', async tc => {
  const s = await studio({ pages: [overview] });
  let clock = Date.now();
  tc.mock.method(Date, 'now', () => clock);
  try {
    const expires = clock + 60_000;
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional expiry fence' });
    await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: 'late.expiry', content: 'Fictional expiry text.',
      valid_from: '2020-01-01', expires_at: new Date(expires).toISOString(), expected_version: 0 }, { keysDir });
    const wrapped = afterPointReceipt(s.db, 1, () => { clock = expires; });
    const res = await appFor(wrapped.db, { attestationMode: 'strict' });
    assert.equal(res.status, 200);
    assert.equal(wrapped.reads(), 1);
    const html = await res.text();
    assert.match(html, /Recent facts withheld:.*a fact expired/);
    assert.doesNotMatch(html, /late\.expiry|Fictional expiry text/);
  } finally { await s.cleanup(); }
});

test('Overview point verification is bounded by the selected recent limit', async () => {
  const s = await studio({ pages: [overview] });
  try {
    const keysDir = join(s.dir, 'keys');
    await createLocalKey(s.db, { keysDir, label: 'fictional bounded recent check' });
    for (const id of ['bound.a', 'bound.b', 'bound.c']) {
      await saveFactDirect(s.db, owner, { collection: 'shared', fact_id: id, content: 'Fictional bounded example.', expected_version: 0 }, { keysDir });
    }
    const wrapped = afterPointReceipt(s.db, 2, () => assert.fail('extra point verification'));
    const model = await overviewModel(wrapped.db, owner, { attestationMode: 'strict', recentLimit: 1 });
    assert.equal(wrapped.reads(), 1);
    assert.equal(model.recentTotal, 3);
    assert.equal(model.publish().recent.length, 1);
  } finally { await s.cleanup(); }
});

test('hostile text in facts and collections is escaped everywhere', async () => {
  const owner = ownerPrincipal({ collections: ['shared'] });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'xss.fact', content: XSS, source: XSS, expected_version: 0 });
  await t.propose('xss.proposal', XSS, { source: XSS });
  const html = await (await t.get('/')).text();
  assertNoRawXss(assert, html);
});

test('notice codes render from the allowlist only and GET never writes', async () => {
  const before = await t.snapshot();
  assert.match(await (await t.get('/?notice=saved')).text(), /Fact saved\./);
  const hostile = await (await t.get('/?notice=%3Cscript%3E&written=%3Cb%3E')).text();
  assert.doesNotMatch(hostile, /<script>|<b>/);
  assert.equal(await t.snapshot(), before);
  assert.equal((await t.post('/', {})).status, 405);
});

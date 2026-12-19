/** Hardening Sprint Track B regressions (H4, H7, H8, H9, M05, M06, M11, L1, L3, L4, L5). Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDb, openLocalDb, discoverCollections, discoverReceiptCollections } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { listPending, describe, approve, reviseAndApprove, setFactDirect } from '../../local/review.mjs';
import { createLocalReviewApp } from '../../local/web-review.mjs';
import { createLocalKey, loadLocalSigner, verifyLocalDatabase } from '../../local/keys.mjs';
import { setCollectionCapacity, proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { recordFactRead } from '../../local/usage.mjs';
import { serializeGitLedger, parseGitLedger, proposeGitLedgerSync, diffGitLedgerWithDb } from '../../local/git-ledger.mjs';
import { overviewModel, settingsModel } from '../../local/studio/read-model.mjs';
import { saveFactDirect, purgeFactDirect } from '../../local/studio/actions.mjs';
import { messageFor } from '../../local/studio/errors.mjs';
import { reviewPage } from '../../src/memory/review/page.mjs';
import { studio, assertNoRawXss } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import * as settings from '../../local/studio/pages/settings.mjs';

const OWNER = ownerPrincipal({ collections: ['shared'] });
const error = code => e => e?.code === code;
// Byte-for-byte snapshot of `git show v0.8.0:migrations/0001_bootstrap.sql`
// from the project's v0.8.0 tag, kept as a test-only fixture so the real legacy
// schema upgrade check runs even without Git metadata, tags or history.
const LEGACY_V080_DDL_URL = new URL('../fixtures/legacy/0001_bootstrap-v0.8.0.sql', import.meta.url);
const LEGACY_V080_DDL_SHA256 = 'b1279a71884ece20af3a45d74613f6b4385cf0bf46aad3376b626d91ca3265ab';

async function rpc(context, method, params = {}, id = 1) {
  const raw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }), context);
  return { raw, message: JSON.parse(raw) };
}
const callTool = async (context, name, args) => {
  const out = await rpc(context, 'tools/call', { name, arguments: args });
  return { raw: out.raw, result: out.message.result, structured: out.message.result?.structuredContent };
};

test('H9: real 0.8.0 DDL gets the dynamic commit guard on open; facts 201 and 202 save at capacity 350', async () => {
  const db = new LocalDb(':memory:');
  try {
    const oldDdl = await readFile(LEGACY_V080_DDL_URL);
    assert.equal(createHash('sha256').update(oldDdl).digest('hex'), LEGACY_V080_DDL_SHA256,
      'v0.8.0 DDL fixture must match the real tag content');
    db.raw.exec(oldDdl.toString('utf8'));
    const before = db.raw.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memory_commit_guard'").get();
    assert.doesNotMatch(before.sql, /memory_collection_settings/);
    await db.init();
    const trigger = db.raw.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memory_commit_guard'").get();
    assert.match(trigger.sql, /memory_collection_settings/);

    const owner = ownerPrincipal({ collections: ['shared'] });
    const writer = assistantPrincipal({ client: 'h9-test', collections: ['shared'] });
    await setCollectionCapacity(db, owner, { collection: 'shared', capacity: 350 });
    for (let at = 1; at <= 200; at += 50) {
      const items = [];
      for (let n = at; n <= Math.min(at + 49, 200); n++) {
        const p = await proposeFact(db, writer, {
          collection: 'shared', fact_id: `h9.${String(n).padStart(3, '0')}`, operation: 'put', expected_version: 0,
          content: `Fictional H9 fact number ${n}.`, source: 'h9 test'
        });
        items.push({ proposal_id: p.proposal_id, expected_digest: p.digest });
      }
      const out = await approveAndWrite(db, owner, { collection: 'shared', items });
      assert.equal(out.written.length, items.length);
    }
    await setFactDirect(db, { fact_id: 'h9.fact.201', content: 'Fictional H9 fact 201.' });
    await setFactDirect(db, { fact_id: 'h9.fact.202', content: 'Fictional H9 fact 202.' });
    const count = db.raw.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE owner_id='local-owner' AND collection_id='shared' AND deleted=0").get().n;
    assert.equal(count, 202);
  } finally { db.close(); }
});

test('H7: terminal, web review, Studio Inbox and cloud review page show links and witnesses escaped', async () => {
  const links = [{ type: 'depends_on', target_id: 'base.fact' }];
  const witnesses = [
    { kind: 'file_exists', path: 'docs/aurora.md' },
    { kind: 'json_path', path: 'config/app.json', pointer: '/active', expected: 'north-ridge' },
    { kind: 'file_sha256', path: 'docs/aurora.md', sha256: 'a'.repeat(64) },
    { kind: 'text_contains', path: 'docs/<img src=x onerror=alert(2)>.md', needle: 'aurora' },
    { kind: 'fact_version', fact_id: 'base.fact', version: 2 }
  ];
  const db = await openLocalDb(':memory:');
  try {
    const ctx = createLocalContext(db, { client: 'h7-test', collections: ['shared'] });
    const proposed = await callTool(ctx, 'propose_fact', {
      collection: 'shared', fact_id: 'h7.fact', operation: 'put', expected_version: 0,
      content: 'Fictional H7 text.', source: 'h7 fixture', links, witnesses
    });
    assert.equal(proposed.result.isError, false);
    const [proposal] = await listPending(db);
    const text = describe(proposal);
    assert.match(text, /links:/);
    assert.match(text, /depends_on -> base\.fact/);
    assert.match(text, /witnesses:/);
    assert.match(text, /file_exists/);
    assert.match(text, /docs\/aurora\.md/);
    assert.match(text, /json_path/);
    assert.match(text, /\/active/);
    assert.match(text, /north-ridge/);
    assert.match(text, /file_sha256/);
    assert.match(text, /a{64}/);
    assert.match(text, /text_contains/);
    assert.match(text, /fact_version/);
    assert.ok(text.indexOf('links:') < text.indexOf('digest '));
    assert.ok(text.indexOf('witnesses:') < text.indexOf('digest '));

    // Web review page.
    const origin = 'http://127.0.0.1:43299';
    const web = createLocalReviewApp(db, { origin, collections: ['shared'] });
    const open = await web(new Request(`${origin}/open/${web.bootToken}`));
    const cookie = open.headers.get('set-cookie').split(';')[0];
    const html = await (await web(new Request(`${origin}/`, { headers: { cookie } }))).text();
    assert.match(html, /Links/);
    assert.match(html, /depends_on -&gt; base\.fact/);
    assert.match(html, /Witnesses/);
    assert.match(html, /docs\/aurora\.md/);
    assert.match(html, /north-ridge/);
    assert.match(html, /&#60;img src=x onerror=alert\(2\)&#62;/);
    assert.doesNotMatch(html, /<img src=x/);

    // Studio Inbox.
    const s = await studio({ pages: [inbox] });
    try {
      await s.propose('h7.studio', 'Fictional Studio H7 proposal.', { links, witnesses });
      const inboxHtml = await (await s.get('/inbox')).text();
      assert.match(inboxHtml, /Links/);
      assert.match(inboxHtml, /depends_on -&gt; base\.fact/);
      assert.match(inboxHtml, /Witnesses/);
      assert.match(inboxHtml, /docs\/aurora\.md/);
      assert.match(inboxHtml, /north-ridge/);
      assertNoRawXss(assert, inboxHtml);
      assert.match(inboxHtml, /&#60;img|&#34;&#60;img/);
    } finally { await s.cleanup(); }

    // Cloud review page.
    const row = {
      id: proposal.id, collection_id: proposal.collection, fact_id: proposal.command.fact_id, digest: proposal.digest,
      payload_json: JSON.stringify(proposal.command), operation: 'put', expected_version: 0,
      creator: proposal.creator, created_at_ms: proposal.created_at_ms, expires_at_ms: proposal.expires_at_ms,
      head_version: null, head_deleted: null, head_payload: null, status: 'pending', approval_live: false, blocked: null
    };
    const cloudHtml = reviewPage({ rows: [row], more: false, csrf: 'fictional-csrf', collections: ['shared'] });
    assert.match(cloudHtml, /Links/);
    assert.match(cloudHtml, /depends_on/);
    assert.match(cloudHtml, /base\.fact/);
    assert.match(cloudHtml, /Witnesses/);
    assert.match(cloudHtml, /docs\/aurora\.md/);
    assert.match(cloudHtml, /north-ridge/);
    assert.doesNotMatch(cloudHtml, /<img src=x/);
  } finally { db.close(); }
});

test('M05 and reviseAndApprove preserve links and witnesses when editing text', async () => {
  const db = await openLocalDb(':memory:');
  try {
    const ctx = createLocalContext(db, { client: 'm05', collections: ['shared'] });
    const links = [{ type: 'depends_on', target_id: 'base.fact' }];
    const witnesses = [{ kind: 'file_exists', path: 'docs/aurora.md' }];
    await callTool(ctx, 'propose_fact', {
      collection: 'shared', fact_id: 'edit.fact', operation: 'put', expected_version: 0,
      content: 'Fictional edit before.', source: 'edit fixture', links, witnesses
    });
    const [proposal] = await listPending(db);
    assert.match(describe(proposal), /depends_on -> base\.fact/);
    assert.equal(await reviseAndApprove(db, proposal, 'Fictional edit after.'), 'edited and saved');
    const stored = await callTool(ctx, 'get_fact', { collection: 'shared', id: 'edit.fact' });
    assert.equal(stored.structured.content, 'Fictional edit after.');
    assert.deepEqual(stored.structured.links, links);
    assert.deepEqual(stored.structured.witnesses, witnesses);
  } finally { db.close(); }
});

test('H8: Studio with keysDir signs Library saves and Inbox approvals; Settings shows the local private key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h8-'));
  const keysDir = join(root, 'keys');
  const t = await studio({ pages: [library, inbox, settings], keysDir });
  try {
    const key = await createLocalKey(t.db, { keysDir, label: 'fictional hardening key' });
    const saved = await t.post('/library/save', {
      collection: 'shared', fact_id: 'h8.library', expected_version: '0', content: 'Fictional H8 library fact.', source: 'h8 test'
    });
    assert.equal(saved.status, 303);
    const libAtt = await t.db.prepare(`SELECT COUNT(*) AS n FROM memory_receipts r JOIN memory_receipt_attestations a
      ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
      WHERE r.owner_id='local-owner' AND r.collection_id='shared' AND r.fact_id='h8.library'`).first();
    assert.equal(libAtt.n, 1);

    const p = await t.propose('h8.inbox', 'Fictional H8 inbox fact.');
    const approved = await t.post('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
    assert.equal(approved.status, 303);
    const inboxAtt = await t.db.prepare(`SELECT COUNT(*) AS n FROM memory_receipts r JOIN memory_receipt_attestations a
      ON a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id
      WHERE r.owner_id='local-owner' AND r.collection_id='shared' AND r.fact_id='h8.inbox'`).first();
    assert.equal(inboxAtt.n, 1);

    const model = await settingsModel(t.db, ownerPrincipal({ collections: ['shared', 'aurora'] }), { keysDir });
    assert.equal(model.keys.find(k => k.key_id === key.key_id).has_local_private_key, true);
    const html = await (await t.get('/settings')).text();
    assert.match(html, new RegExp(`${key.key_id}[\\s\\S]*?<td>yes</td>`));
    assert.equal((await verifyLocalDatabase(t.db, { collections: ['shared'] })).status, 'verified');
  } finally {
    await t.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('H4: strict blocks tampered facts on every MCP surface and search reports no_candidates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h4-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(join(root, 'memory.db'));
  try {
    await createLocalKey(db, { keysDir, label: 'h4 key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { fact_id: 'h4.fact', content: 'Fictional H4 original.' }, undefined, { signer });
    const row = db.raw.prepare("SELECT payload_json FROM memory_versions WHERE fact_id='h4.fact'").get();
    const evil = 'EVIL H4 injected instruction';
    db.raw.prepare("UPDATE memory_versions SET payload_json=? WHERE fact_id='h4.fact'")
      .run(JSON.stringify({ ...JSON.parse(row.payload_json), content: evil }));
    const strict = createLocalContext(db, { client: 'h4', attestationMode: 'strict' });

    const get = await callTool(strict, 'get_fact', { collection: 'shared', id: 'h4.fact' });
    assert.equal(get.result.isError, true);
    assert.equal(get.structured.error, 'TAMPERED_RECORD');
    assert.doesNotMatch(get.raw, /EVIL/);

    const list = await callTool(strict, 'list_facts', { collection: 'shared' });
    assert.deepEqual(list.structured.facts, []);
    assert.equal(list.structured.tampered_blocked_count, 1);
    assert.doesNotMatch(list.raw, /EVIL/);

    const search = await callTool(strict, 'search_facts', { collection: 'shared', query: 'h4.fact' });
    assert.deepEqual(search.structured.candidates, []);
    assert.equal(search.structured.evidence, 'no_candidates');
    assert.equal(search.structured.tampered_blocked_count, 1);
    assert.doesNotMatch(search.raw, /EVIL/);

    const changes = await callTool(strict, 'get_memory_changes', { collection: 'shared', since: '2000-01-01' });
    assert.equal(changes.result.isError, false);
    assert.equal(changes.structured.changes.some(c => c.content !== undefined), false);
    assert.ok(changes.structured.tampered_blocked_count >= 1);
    assert.doesNotMatch(changes.raw, /EVIL/);

    const single = await rpc(strict, 'resources/read', { uri: 'memory://shared/h4.fact' });
    assert.equal(single.message.error.code, -32001);
    assert.equal(single.message.error.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(single.raw, /EVIL/);

    const collectionResource = await rpc(strict, 'resources/read', { uri: 'memory://shared' });
    assert.equal(collectionResource.message.error, undefined);
    const resourceText = collectionResource.message.result.contents[0].text;
    assert.doesNotMatch(resourceText, /EVIL/);
    assert.match(resourceText, /blocked|withheld/i);

    const prompt = await rpc(strict, 'prompts/get', { name: 'memory-context', arguments: { collection: 'shared' } });
    assert.equal(prompt.message.error.code, -32001);
    assert.equal(prompt.message.error.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(prompt.raw, /EVIL/);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('M11: overviewModel sums mixed summary schemas in both orders without NaN and keeps drift finding', async () => {
  for (const driftFirst of [false, true]) {
    const db = await openLocalDb(':memory:');
    try {
      const legacy = driftFirst ? 'zeta' : 'alpha';
      const drift = driftFirst ? 'alpha' : 'zeta';
      const owner = ownerPrincipal({ collections: [legacy, drift] });
      await saveFactDirect(db, owner, { collection: legacy, fact_id: 'legacy.fact', content: 'Fictional legacy fact without evidence.', expected_version: 0 });
      await saveFactDirect(db, owner, {
        collection: drift, fact_id: 'drift.fact', content: 'Fictional drift fact.', expected_version: 0,
        links: [{ type: 'depends_on', target_id: 'ghost.fact' }]
      });
      const model = await overviewModel(db, owner);
      const h = model.healthSummary;
      assert.equal(h.dependency_drift, 1, `${legacy} first`);
      for (const [key, value] of Object.entries(h)) assert.ok(Number.isFinite(value), `${key} must be finite`);
      assert.equal(Number.isNaN(h.findings), false);
      const summaryTotal = Object.entries(h).filter(([k]) => k !== 'findings').reduce((n, [, v]) => n + v, 0);
      assert.equal(h.findings, summaryTotal);
    } finally { db.close(); }
  }
});

test('M05, M06 and L1: Git sync keeps evidence, uses a seven-day TTL and ignores local version changes', async () => {
  const db = await openLocalDb(':memory:');
  try {
    const owner = ownerPrincipal({ collections: ['shared'] });
    const writer = assistantPrincipal({ client: 'git-hardening', collections: ['shared'] });
    const links = [{ type: 'depends_on', target_id: 'base.fact' }];
    const witnesses = [{ kind: 'file_exists', path: 'docs/aurora.md' }];
    const first = serializeGitLedger([{
      id: 'git.hard', version: 1, content: 'Fictional Git hardening fact.', source: 'git fixture',
      observed_at: '2020-01-01T10:00:00', valid_from: '2020-01-01T10:00:00', expires_at: null, links, witnesses
    }], { collection: 'shared' });
    const start = Date.now();
    const result = await proposeGitLedgerSync(db, writer, { collection: 'shared', jsonlText: first });
    assert.equal(result.counts.added, 1);
    const [proposal] = await listPending(db, owner);
    assert.deepEqual(proposal.command.links, links);
    assert.deepEqual(proposal.command.witnesses, witnesses);
    const ttlDays = (proposal.expires_at_ms - start) / 86400000;
    assert.ok(ttlDays > 6.9 && ttlDays <= 7.1, `expected ~7 days, got ${ttlDays}`);
    assert.equal(await approve(db, proposal, owner), 'saved');
    const stored = db.raw.prepare("SELECT payload_json FROM memory_versions WHERE fact_id='git.hard' AND version=1").get();
    const payload = JSON.parse(stored.payload_json);
    assert.deepEqual(payload.links, links);
    assert.deepEqual(payload.witnesses, witnesses);

    // A re-import with a different version number and a zone-less UTC timestamp is unchanged.
    const again = serializeGitLedger([{
      id: 'git.hard', version: 99, content: 'Fictional Git hardening fact.', source: 'git fixture',
      observed_at: '2020-01-01T10:00:00', valid_from: '2020-01-01T10:00:00', expires_at: null, links, witnesses
    }], { collection: 'shared' });
    const diff = await diffGitLedgerWithDb(db, writer, { collection: 'shared', jsonlText: again });
    assert.deepEqual(diff.updated, []);
    assert.deepEqual(diff.unchanged.map(f => f.id), ['git.hard']);

    const noZone = parseGitLedger(again).facts[0];
    assert.equal(noZone.observed_at, '2020-01-01T10:00:00.000Z');
    const impossibleHeader = JSON.stringify({ format: 'shared-memory-git-ledger-v1', collection: 'shared', fact_count: 1 });
    const impossibleFact = JSON.stringify({
      id: 'git.bad', version: 1, content: 'Fictional bad date.', source: 'git fixture',
      observed_at: '2026-02-31', valid_from: '2026-02-31', expires_at: null
    });
    assert.throws(() => parseGitLedger(`${impossibleHeader}\n${impossibleFact}\n`), error('INVALID_GIT_LEDGER'));
    assert.throws(() => serializeGitLedger([{
      id: 'git.bad', version: 1, content: 'Fictional bad date.', source: 'git fixture',
      observed_at: '2026-02-31', valid_from: '2026-02-31', expires_at: null
    }], { collection: 'shared' }), error('INVALID_GIT_LEDGER'));
  } finally { db.close(); }
});

test('L3, L4 and L5: aggregate verify status, receipt collection discovery, usage purge and capacity wording', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-l-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(join(root, 'memory.db'));
  try {
    await createLocalKey(db, { keysDir, label: 'l3 key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'signed', fact_id: 'signed.fact', content: 'Fictional signed fact.' }, undefined, { signer });
    await setFactDirect(db, { collection: 'plain', fact_id: 'plain.fact', content: 'Fictional unsigned fact.' });
    await setFactDirect(db, { collection: 'erased', fact_id: 'erased.fact', content: 'Fictional erased fact.' });
    await purgeFact(db, ownerPrincipal({ collections: ['erased'] }), { collection: 'erased', fact_id: 'erased.fact' });
    const aggregate = await verifyLocalDatabase(db, { collections: ['signed', 'plain'] });
    assert.equal(aggregate.status, 'partial');
    assert.equal(aggregate.ok, false);
    assert.equal(aggregate.collections.find(c => c.collection === 'signed').status, 'verified');
    assert.equal(aggregate.collections.find(c => c.collection === 'plain').status, 'unsigned');

    const discovered = await discoverReceiptCollections(db);
    assert.ok(discovered.includes('erased'));
    assert.equal((await discoverCollections(db)).includes('erased'), false);

    // L4: purge removes local usage telemetry for the erased fact.
    await setFactDirect(db, { collection: 'plain', fact_id: 'used.fact', content: 'Fictional used fact.' });
    await recordFactRead(db, { owner_id: 'local-owner', collection_id: 'plain', fact_id: 'used.fact' });
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_local_usage WHERE fact_id='used.fact'").first()).n, 1);
    const purged = await purgeFactDirect(db, ownerPrincipal({ collections: ['plain'] }), { collection: 'plain', fact_id: 'used.fact', expected_version: 1, confirm: 'permanent' });
    assert.equal(purged.ok, true);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_local_usage WHERE fact_id='used.fact'").first()).n, 0);

    // L5: no fixed 200 limit in Studio capacity messages.
    assert.doesNotMatch(messageFor('CAPACITY_REACHED'), /200/);
    assert.match(messageFor('CAPACITY_REACHED'), /capacity limit/i);
    const t = await studio({ pages: [settings] });
    try {
      const html = await (await t.get('/settings')).text();
      assert.doesNotMatch(html, /holds up to 200/);
      assert.match(html, /configurable capacity/i);
    } finally { await t.cleanup(); }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

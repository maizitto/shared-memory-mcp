/** Configurable capacity, external signer bridge, signed web review, Studio time-travel/evidence/usage. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb, LOCAL_OWNER } from '../../local/db.mjs';
import { assistantPrincipal, ownerPrincipal, createLocalContext, handleLine } from '../../local/runtime.mjs';
import { listPending, approve } from '../../local/review.mjs';
import { loadLocalSigner, listLocalKeys, signReceiptsForProposals } from '../../local/keys.mjs';
import { createCommandSigner, registerExternalSignerKey, EXTERNAL_KEY_FORMAT } from '../../local/external-signer.mjs';
import { createLocalReviewApp } from '../../local/web-review.mjs';
import { generateOwnerKeyPair, verifyChainHashSignature, verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { proposeFact, approveAndWrite, commitProposal, getCollectionCapacity, setCollectionCapacity, DEFAULT_CAPACITY, MAX_CAPACITY, MemoryError } from '../../src/memory/ledger.mjs';
import { studio, assertNoRawXss } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as health from '../../local/studio/pages/health.mjs';

let dir, db;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'capacity-signer-')); db = await openLocalDb(join(dir, 'memory.db')); });
afterEach(async () => { try { db.close(); } catch { /* closed */ } await rm(dir, { recursive: true, force: true }); });

const owner = ownerPrincipal({ collections: ['shared'] });
const writer = assistantPrincipal({ client: 'cap-test', collections: ['shared'] });
const code = promise => promise.then(() => null, error => error?.code ?? String(error));

async function propose(id, extra = {}) {
  return proposeFact(db, writer, { collection: 'shared', fact_id: id, operation: 'put', expected_version: 0, content: `Fictional fact ${id}.`, source: 'capacity test', ...extra });
}
async function addFacts(from, to) {
  const written = [];
  for (let at = from; at <= to; at += 50) {
    const items = [];
    for (let n = at; n <= Math.min(to, at + 49); n++) { const p = await propose(`cap-${n}`); items.push({ proposal_id: p.proposal_id, expected_digest: p.digest }); }
    written.push(...(await approveAndWrite(db, owner, { collection: 'shared', items })).written);
  }
  return written;
}

test('capacity: default 200, raised on demand, never below live facts, guard follows the setting', async () => {
  assert.equal(DEFAULT_CAPACITY, 200);
  assert.equal(MAX_CAPACITY, 10000);
  assert.equal(await getCollectionCapacity(db, LOCAL_OWNER, 'shared'), 200);
  assert.equal((await addFacts(1, 200)).length, 200);

  const p201 = await propose('cap-201');
  await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: p201.proposal_id, expected_digest: p201.digest }] });
  assert.equal(await code(commitProposal(db, writer, { collection: 'shared', proposal_id: p201.proposal_id }, 'put')), 'CAPACITY_REACHED');

  const raised = await setCollectionCapacity(db, owner, { collection: 'shared', capacity: 250 }, 1234);
  assert.deepEqual(raised, { collection: 'shared', capacity: 250, live_facts: 200, updated_at_ms: 1234 });
  assert.equal(await getCollectionCapacity(db, LOCAL_OWNER, 'shared'), 250);
  assert.equal((await commitProposal(db, writer, { collection: 'shared', proposal_id: p201.proposal_id }, 'put')).status, 'stored');
  assert.equal((await addFacts(202, 205)).length, 4);

  assert.equal(await code(setCollectionCapacity(db, owner, { collection: 'shared', capacity: 100 })), 'CAPACITY_BELOW_LIVE');
  for (const bad of [0, -1, 10001, 1.5, '300', null]) assert.equal(await code(setCollectionCapacity(db, owner, { collection: 'shared', capacity: bad })), 'INVALID_ARGUMENTS', String(bad));
  assert.equal(await code(setCollectionCapacity(db, writer, { collection: 'shared', capacity: 300 })), 'FORBIDDEN');
  assert.equal((await setCollectionCapacity(db, owner, { collection: 'shared', capacity: 205 })).capacity, 205);

  const p206 = await propose('cap-206');
  const out = await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: p206.proposal_id, expected_digest: p206.digest }] });
  assert.deepEqual(out.written, []);
  assert.equal(await code(commitProposal(db, writer, { collection: 'shared', proposal_id: p206.proposal_id }, 'put')), 'CAPACITY_REACHED');
  // Another collection keeps the default.
  assert.equal(await getCollectionCapacity(db, LOCAL_OWNER, 'aurora'), 200);
});

test('M10: capacity getter surfaces storage errors, setter counts occupancy atomically and stays aligned with the guard', async () => {
  const missing = { prepare: () => ({ bind() { return this; }, first: async () => { throw new Error('no such table: memory_collection_settings'); } }) };
  assert.equal(await getCollectionCapacity(missing, LOCAL_OWNER, 'shared'), 200);
  const busy = { prepare: () => ({ bind() { return this; }, first: async () => { throw new Error('SQLITE_BUSY: database is locked'); } }) };
  await assert.rejects(getCollectionCapacity(busy, LOCAL_OWNER, 'shared'), /SQLITE_BUSY/);

  // Two expired-by-time heads: valid_facts would be 0, but the SQL guard counts occupancy = 2.
  await propose('expired-1', { valid_from: '2020-01-01T00:00:00Z', expires_at: '2021-01-01T00:00:00Z' });
  const [p1] = await listPending(db);
  await approve(db, p1, owner);
  await propose('expired-2', { valid_from: '2020-01-01T00:00:00Z', expires_at: '2021-01-01T00:00:00Z' });
  const [p2] = await listPending(db);
  await approve(db, p2, owner);
  assert.equal(await code(setCollectionCapacity(db, owner, { collection: 'shared', capacity: 1 })), 'CAPACITY_BELOW_LIVE');
  assert.equal(await getCollectionCapacity(db, LOCAL_OWNER, 'shared'), 200);
  const raised = await setCollectionCapacity(db, owner, { collection: 'shared', capacity: 2 }, 4321);
  assert.deepEqual(raised, { collection: 'shared', capacity: 2, live_facts: 2, updated_at_ms: 4321 });
});

test('capacity: a database created with the old fixed guard gets the configurable guard on open', async () => {
  const path = join(dir, 'old.db');
  const first = await openLocalDb(path);
  await first.prepare('DROP TRIGGER memory_commit_guard').run();
  await first.prepare('DROP TABLE memory_collection_settings').run();
  first.close();
  const reopened = await openLocalDb(path);
  try {
    const trigger = await reopened.prepare("SELECT sql FROM sqlite_master WHERE name='memory_commit_guard'").first();
    assert.match(trigger.sql, /memory_collection_settings/);
    assert.equal(await getCollectionCapacity(reopened, LOCAL_OWNER, 'shared'), 200);
  } finally { reopened.close(); }
});

// A tiny external signer, as a Touch ID helper would be: reads the chain hash on stdin, prints a raw ES256 signature.
async function helper(name, body) { const file = join(dir, name); await writeFile(file, body); return file; }
const SIGNER_JS = `import { readFileSync } from 'node:fs';
const jwk = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const hash = readFileSync(0, 'utf8').trim();
const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(hash));
process.stdout.write(Buffer.from(sig).toString('base64url') + '\\n');`;

async function externalKey(extra = {}) {
  const pair = await generateOwnerKeyPair();
  const jwkFile = join(dir, 'helper-key.json');
  await writeFile(jwkFile, JSON.stringify(pair.private_jwk));
  const script = await helper('sign.mjs', SIGNER_JS);
  const keysDir = join(dir, 'keys');
  const registered = await registerExternalSignerKey(db, { keysDir, key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional touch id', provider: 'test-helper', command: process.execPath, args: [script, jwkFile], principal: ownerPrincipal(), ...extra });
  return { pair, keysDir, registered };
}

test('external signer: descriptor holds no private key, signs through the command, chain verifies', async () => {
  const { pair, keysDir, registered } = await externalKey();
  assert.equal(registered.active, true);
  const descriptorPath = join(keysDir, `${pair.key_id}.json`);
  assert.equal((await stat(descriptorPath)).mode & 0o777, 0o600);
  const raw = await readFile(descriptorPath, 'utf8');
  const descriptor = JSON.parse(raw);
  assert.equal(descriptor.format, EXTERNAL_KEY_FORMAT);
  assert.equal(descriptor.provider, 'test-helper');
  assert.equal(descriptor.private_jwk, undefined);
  assert.equal(descriptor.public_jwk.d, undefined);
  assert.ok(!raw.includes(pair.private_jwk.d), 'private scalar never reaches the keystore');

  const listed = (await listLocalKeys(db, { keysDir })).find(k => k.key_id === pair.key_id);
  assert.equal(listed.external, true);
  assert.equal(listed.provider, 'test-helper');
  assert.equal(listed.has_local_private_key, false);
  assert.equal(listed.active, true);

  const signer = await loadLocalSigner({ keysDir });
  assert.equal(signer.key_id, pair.key_id);
  assert.equal(signer.external, true);
  await propose('signed.one');
  const [proposal] = await listPending(db);
  assert.equal(await approve(db, proposal, undefined, { signer }), 'saved');
  const verdict = await verifyCollectionChain(db, LOCAL_OWNER, 'shared');
  assert.equal(verdict.status, 'verified');
});

test('external signer: failures and malformed output are EXTERNAL_SIGNER_FAILED; arguments are validated', async () => {
  const hash = 'a'.repeat(64);
  const keyId = `k-${'0'.repeat(24)}`;
  const run = body => helper(`h-${Math.random().toString(36).slice(2)}.mjs`, body);
  const cases = {
    exit: await run('process.exit(3);'),
    garbage: await run("process.stdout.write('not a signature');"),
    short: await run("process.stdout.write(Buffer.alloc(63, 1).toString('base64url'));"),
    long: await run("process.stdout.write(Buffer.alloc(65, 1).toString('base64url'));"),
    standardBase64: await run("process.stdout.write(Buffer.alloc(64, 251).toString('base64'));"),
    empty: await run('')
  };
  for (const [name, script] of Object.entries(cases)) {
    const signer = createCommandSigner({ key_id: keyId, command: process.execPath, args: [script] });
    assert.equal(await code(signer.sign(hash)), 'EXTERNAL_SIGNER_FAILED', name);
  }
  assert.equal(await code(createCommandSigner({ key_id: keyId, command: join(dir, 'missing-binary') }).sign(hash)), 'EXTERNAL_SIGNER_FAILED');
  const slow = await run('setTimeout(() => {}, 5000);');
  assert.equal(await code(createCommandSigner({ key_id: keyId, command: process.execPath, args: [slow], timeoutMs: 200 }).sign(hash)), 'EXTERNAL_SIGNER_FAILED');
  const good = createCommandSigner({ key_id: keyId, command: process.execPath, args: [cases.exit] });
  assert.equal(await code(good.sign('not-hex')), 'INVALID_ARGUMENTS');
  for (const bad of [{ command: '' }, { command: 'a\0b' }, { command: process.execPath, args: 'x' }, { command: process.execPath, args: [1] }]) {
    assert.throws(() => createCommandSigner({ key_id: keyId, ...bad }), error => error instanceof MemoryError && error.code === 'INVALID_ARGUMENTS');
  }
  assert.throws(() => createCommandSigner({ key_id: 'nope', command: process.execPath }), error => error.code === 'INVALID_KEY_ID');
});

test('M09: external signer receives a minimal environment and bounded arguments', async () => {
  const pair = await generateOwnerKeyPair();
  const jwkFile = join(dir, 'env-helper-key.json');
  await writeFile(jwkFile, JSON.stringify(pair.private_jwk));
  const script = await helper('env-sign.mjs', `if (process.env.FICTIONAL_SIGNING_SECRET || process.env.SHARED_MEMORY_KEY_PASSPHRASE || process.env.SHARED_MEMORY_SYNC_TOKEN) process.exit(5);\n${SIGNER_JS}`);
  const previous = process.env.FICTIONAL_SIGNING_SECRET, prevPass = process.env.SHARED_MEMORY_KEY_PASSPHRASE, prevToken = process.env.SHARED_MEMORY_SYNC_TOKEN;
  process.env.FICTIONAL_SIGNING_SECRET = 'fictional-secret-that-must-not-leak';
  process.env.SHARED_MEMORY_KEY_PASSPHRASE = 'fictional-env-passphrase-must-not-leak';
  process.env.SHARED_MEMORY_SYNC_TOKEN = 'fictional-env-token-must-not-leak';
  try {
    const signer = createCommandSigner({ key_id: pair.key_id, command: process.execPath, args: [script, jwkFile] });
    const signature = await signer.sign('c'.repeat(64));
    assert.equal(await verifyChainHashSignature(pair.public_jwk, 'c'.repeat(64), signature), true);
  } finally {
    if (previous === undefined) delete process.env.FICTIONAL_SIGNING_SECRET; else process.env.FICTIONAL_SIGNING_SECRET = previous;
    if (prevPass === undefined) delete process.env.SHARED_MEMORY_KEY_PASSPHRASE; else process.env.SHARED_MEMORY_KEY_PASSPHRASE = prevPass;
    if (prevToken === undefined) delete process.env.SHARED_MEMORY_SYNC_TOKEN; else process.env.SHARED_MEMORY_SYNC_TOKEN = prevToken;
  }
  const invalid = fn => assert.throws(fn, e => e instanceof MemoryError && e.code === 'INVALID_ARGUMENTS');
  invalid(() => createCommandSigner({ key_id: pair.key_id, command: process.execPath, args: Array.from({ length: 65 }, () => 'x') }));
  invalid(() => createCommandSigner({ key_id: pair.key_id, command: process.execPath, args: ['x'.repeat(4097)] }));
  invalid(() => createCommandSigner({ key_id: pair.key_id, command: process.execPath, timeoutMs: 120001 }));
});

test('external signer: a signature from the wrong key is refused, never stored', async () => {
  const { pair, keysDir } = await externalKey();
  const other = await generateOwnerKeyPair();
  await writeFile(join(dir, 'helper-key.json'), JSON.stringify(other.private_jwk)); // helper now signs with a foreign key
  const signer = await loadLocalSigner({ keysDir });
  assert.equal(signer.key_id, pair.key_id);
  await propose('forged.one');
  const [proposal] = await listPending(db);
  const outcome = await code(approve(db, proposal, undefined, { signer }));
  const verdict = await verifyCollectionChain(db, LOCAL_OWNER, 'shared');
  assert.equal(outcome, 'SIGNATURE_INVALID', 'a foreign signature is refused before it is stored');
  assert.equal(verdict.status, 'unsigned');
});

test('web review signs approvals with the active external key and the chain verifies', async () => {
  const { keysDir } = await externalKey();
  const origin = 'http://127.0.0.1:43211';
  const app = createLocalReviewApp(db, { origin, collections: ['shared'], keysDir });
  const context = createLocalContext(db, { client: 'web-signer-test', collections: ['shared'] });
  const call = async (name, args) => JSON.parse(JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)).result.content[0].text);
  await call('propose_fact', { collection: 'shared', fact_id: 'web.signed', operation: 'put', expected_version: 0, content: 'Fictional web approved fact.', source: 'web test' });
  const open = await app(new Request(`${origin}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const html = await (await app(new Request(`${origin}/`, { headers: { cookie } }))).text();
  const hiddenVal = name => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)[1];
  const post = (path, fields) => app(new Request(origin + path, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }));
  const res = await post('/approve', { csrf: hiddenVal('csrf'), collection: 'shared', proposal_id: hiddenVal('proposal_id'), expected_digest: hiddenVal('expected_digest') });
  assert.equal(res.status, 303);
  assert.match(decodeURIComponent(res.headers.get('location')), /saved/);
  const verdict = await verifyCollectionChain(db, LOCAL_OWNER, 'shared');
  assert.equal(verdict.status, 'verified');
  assert.equal(verdict.verified_count, 1);
});

test('web review without a signer or keysDir stays unsigned (unchanged behaviour)', async () => {
  const origin = 'http://127.0.0.1:43212';
  const app = createLocalReviewApp(db, { origin, collections: ['shared'] });
  await propose('web.plain');
  const open = await app(new Request(`${origin}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const html = await (await app(new Request(`${origin}/`, { headers: { cookie } }))).text();
  const val = name => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)[1];
  await app(new Request(`${origin}/approve`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: val('csrf'), collection: 'shared', proposal_id: val('proposal_id'), expected_digest: val('expected_digest') }).toString() }));
  assert.equal((await verifyCollectionChain(db, LOCAL_OWNER, 'shared')).status, 'unsigned');
});

test('signReceiptsForProposals still accepts a plain signer object', async () => {
  assert.deepEqual(await signReceiptsForProposals(db, { collection_id: 'shared', proposalIds: ['x'], signer: null }), []);
});

// ---- Memory Studio 1.0 ----
async function studioWithFact({ links, witnesses } = {}) {
  const t = await studio({ pages: [library, health] });
  await t.propose('garden.beds', 'Fictional raised beds are built from larch.', { ...(links && { links }), ...(witnesses && { witnesses }) });
  const [proposal] = await listPending(t.db);
  assert.equal(await approve(t.db, proposal, undefined), 'saved');
  return t;
}

test('Studio Library detail shows Links & evidence and a read-only time-travel panel', async () => {
  const t = await studioWithFact({ links: [{ target_id: 'soil.base', type: 'depends_on' }], witnesses: [{ kind: 'file_exists', path: 'docs/<img src=x onerror=alert(2)>.md' }, { kind: 'fact_version', fact_id: 'soil.base', version: 1 }] });
  try {
    const before = await t.snapshot();
    const html = await (await t.get('/library/fact/shared/garden.beds')).text();
    assert.match(html, /Links &amp; evidence/);
    assert.match(html, /depends on: <a href="\/library\/fact\/shared\/soil\.base">soil\.base<\/a>/);
    assert.match(html, /file exists/);
    assert.match(html, /fact version/);
    assertNoRawXss(assert, html);
    assert.match(html, /<details class="panel"><summary>Time-travel \(as_of\)<\/summary>/);
    assert.match(html, /<form class="filters" method="get" action="\/library\/fact\/shared\/garden\.beds"/);

    const now = new Date().toISOString();
    const found = await (await t.get(`/library/fact/shared/garden.beds?valid_at=${encodeURIComponent(now)}`)).text();
    assert.match(found, /<details class="panel" open><summary>Time-travel/);
    assert.match(found, /<strong>Version 1<\/strong> was valid at/);
    assert.match(found, /Fictional raised beds are built from larch\./);

    const early = await (await t.get('/library/fact/shared/garden.beds?valid_at=2000-01-01')).text();
    assert.match(early, /not valid at that time/);
    const unrecorded = await (await t.get(`/library/fact/shared/garden.beds?valid_at=${encodeURIComponent(now)}&recorded_at=2000-01-01`)).text();
    assert.match(unrecorded, /No version of this fact was recorded then/);
    const invalid = await t.get('/library/fact/shared/garden.beds?valid_at=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    assert.equal(invalid.status, 200);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /That date is not valid/);
    assertNoRawXss(assert, invalidHtml);
    assert.equal(await t.snapshot(), before, 'looking changes nothing');
  } finally { await t.cleanup(); }
});

test('Studio read model: factDetail exposes links, witnesses and a clean asOf state', async () => {
  const t = await studioWithFact({ links: [{ target_id: 'soil.base', type: 'depends_on' }], witnesses: [{ kind: 'fact_version', fact_id: 'soil.base', version: 1 }] });
  try {
    const principal = ownerPrincipal({ collections: ['shared', 'aurora'] });
    const { factDetail, collectionsModel } = await import('../../local/studio/read-model.mjs');
    const d = await factDetail(t.db, principal, { collection: 'shared', id: 'garden.beds', valid_at: '2000-01-01' });
    assert.deepEqual(d.links, [{ target_id: 'soil.base', type: 'depends_on' }]);
    assert.equal(d.witnesses.length, 1);
    assert.deepEqual({ ...d.asOf }, { valid_at: '2000-01-01', recorded_at: null, fact: null, error: 'NOT_CURRENT' });
    assert.equal((await factDetail(t.db, principal, { collection: 'shared', id: 'garden.beds' })).asOf, null);
    await setCollectionCapacity(t.db, principal, { collection: 'shared', capacity: 500 });
    const cols = await collectionsModel(t.db, principal);
    assert.equal(cols.find(c => c.name === 'shared').capacity, 500);
    assert.equal(cols.find(c => c.name === 'aurora').capacity, 200);
  } finally { await t.cleanup(); }
});

test('Studio Health shows unused & cold facts from local usage, read-only and escaped', async () => {
  const t = await studioWithFact();
  try {
    const before = await t.snapshot();
    const html = await (await t.get('/health')).text();
    assert.match(html, /Unused &amp; cold facts \(1 never read, 0 cold\)/);
    assert.match(html, /<a href="\/library\/fact\/shared\/garden\.beds">garden\.beds<\/a>/);
    assert.equal(await t.snapshot(), before);
  } finally { await t.cleanup(); }
});

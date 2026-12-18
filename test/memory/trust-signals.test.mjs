/** Evidence bundle and explicit contested state: deterministic, native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { listPending, describe, approve, setFactDirect } from '../../local/review.mjs';
import { createLocalKey, loadLocalSigner, revokeLocalKey } from '../../local/keys.mjs';
import { publicKeyFingerprint } from '../../src/memory/attestation.mjs';
import { inboxModel } from '../../local/studio/read-model.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { proposeFact, approveAndWrite, MemoryError } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { detectExplicitConflicts, findProposalConflicts, buildTrustBundle, validityState } from '../../src/memory/trust.mjs';

const NOW = Date.UTC(2026, 5, 1);
const VALID = { valid_from: '2020-01-01T00:00:00Z', expires_at: null };
const row = (id, payload = {}, extra = {}) => ({ id, fact_id: id, collection_id: 'shared', version: 1, deleted: 0, payload_json: JSON.stringify({ content: `fictional-${id}`, ...VALID, ...payload }), ...extra });

test('pure conflict detection is bidirectional and never exposes ineligible targets', () => {
 const rows = [
  row('a', { links: [{ type: 'contradicts', target_id: 'b' }, { type: 'depends_on', target_id: 'hidden' }] }),
  row('b', {}),
  row('c', { links: [{ type: 'supersedes', target_id: 'd' }] }),
  row('d', {}),
  row('hidden', {}, { deleted: 1 }),
  row('expired', { expires_at: '2025-01-01T00:00:00Z' })
 ];
 const index = detectExplicitConflicts(rows, { now: NOW });
 assert.deepEqual(index.contested_ids, ['a', 'b', 'c', 'd']);
 assert.deepEqual(index.by_id.get('a').map(r => [r.type, r.direction, r.other_id]), [['contradicts', 'outgoing', 'b']]);
 assert.deepEqual(index.by_id.get('b').map(r => [r.type, r.direction, r.other_id]), [['contradicts', 'incoming', 'a']]);
 assert.deepEqual(index.by_id.get('c').map(r => [r.type, r.direction, r.other_id]), [['supersedes', 'outgoing', 'd']]);
 assert.deepEqual(index.by_id.get('d').map(r => [r.type, r.direction, r.other_id]), [['supersedes', 'incoming', 'c']]);
 assert.doesNotMatch(JSON.stringify([...index.by_id.values()]), /hidden|expired/);
 assert.equal(validityState({ valid_from: '2030-01-01' }, NOW), 'not_yet_valid');

 const outgoing = findProposalConflicts({ fact_id: 'new', operation: 'put', links: [{ type: 'contradicts', target_id: 'a' }] }, rows, { now: NOW });
 assert.deepEqual(outgoing, [{ type: 'contradicts', direction: 'outgoing', target_id: 'a', target_version: 1 }]);
 const reverseRows = [...rows, row('peer', { links: [{ type: 'supersedes', target_id: 'new' }] })];
 const incoming = findProposalConflicts({ fact_id: 'new', operation: 'put', links: [] }, reverseRows, { now: NOW });
 assert.deepEqual(incoming, [{ type: 'supersedes', direction: 'incoming', target_id: 'peer', target_version: 1 }]);
 assert.deepEqual(findProposalConflicts({ fact_id: 'new', operation: 'put', links: [{ type: 'contradicts', target_id: 'hidden' }] }, rows, { now: NOW }), []);

 const trust = buildTrustBundle({ id: 'a', collection: 'shared', version: 1, content: 'fictional-a', source: 's', observed_at: '2020-01-01T00:00:00Z', ...VALID, actor: 'a', recorded_at_utc: '2020-01-01T00:00:00.000Z' },
  { conflicts: index.by_id.get('a'), signature: { status: 'unsigned', reason: 'UNSIGNED_RECEIPT' }, evidence: { status: 'not_checked', reason: 'NO_EVIDENCE', drifted: false }, now: NOW, collection: 'shared' });
 assert.equal(trust.status, 'contested');
 assert.equal(trust.conflict.explicit, true);
 assert.equal(trust.trusted, false);
 assert.deepEqual(trust.conflict.relations.map(r => [r.type, r.direction, r.other_id, r.other_version]), [['contradicts', 'outgoing', 'b', 1]]);
});

let dir, path, db, ctx, rpcId;
async function freshLocal() {
 dir = await mkdtemp(join(tmpdir(), 'trust-signals-'));
 path = join(dir, 'memory.db');
 db = await openLocalDb(path);
 ctx = createLocalContext(db, { client: 'trust-test', collections: ['shared', 'other'] });
 rpcId = 0;
}
afterEach(async () => { try { db?.close(); } catch { /* closed */ } db = null; if (dir) await rm(dir, { recursive: true, force: true }); dir = null; });
beforeEach(async () => { await freshLocal(); });

async function rpc(method, params, context = ctx) {
 const out = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), context);
 return JSON.parse(out);
}
async function call(name, args, context = ctx) {
 const { result } = await rpc('tools/call', { name, arguments: args }, context);
 return { ...result.structuredContent, isError: result.isError };
}
const set = (id, content, extra = {}, collection = 'shared') => setFactDirect(db, { collection, fact_id: id, content, source: 'fictional trust test', ...extra }, ownerPrincipal({ collections: ['shared', 'other'] }));
const propose = (id, content, extra = {}) => call('propose_fact', { collection: 'shared', fact_id: id, operation: 'put', expected_version: 0, content, source: 'fictional trust test', ...extra });

test('MCP reads carry the evidence bundle; signatures and evidence are never overstated', async () => {
 await set('plain', 'Fictional plain fact.');
 const fact = await call('get_fact', { collection: 'shared', id: 'plain' });
 assert.equal(fact.status, 'current');
 assert.equal(fact.trust.status, 'current');
 assert.equal(fact.trust.version, 1);
 assert.deepEqual(fact.trust.provenance, { collection: 'shared', fact_id: 'plain', version: 1, source: 'fictional trust test', actor: 'connection:owner-cli', recorded_at_utc: fact.recorded_at_utc });
 assert.equal(fact.trust.validity.state, 'valid');
 assert.equal(fact.trust.signature.status, 'unsigned');
 assert.equal(fact.trust.anchored, false);
 assert.equal(fact.trust.signature.anchored, false);
 assert.equal(fact.trust.evidence.status, 'not_checked');
 assert.equal(fact.trust.evidence.reason, 'NO_EVIDENCE');
 assert.deepEqual(fact.trust.conflict, { explicit: false, contested: false, relations: [] });
 assert.equal(fact.trust.trusted, false);
 assert.doesNotMatch(JSON.stringify(fact), /"status":"verified"/);

 const listed = await call('list_facts', { collection: 'shared' });
 assert.equal(listed.facts[0].status, 'current');
 assert.equal(listed.facts[0].trust.signature.status, 'unsigned');
 const searched = await call('search_facts', { collection: 'shared', query: 'plain', mode: 'lexical' });
 assert.equal(searched.candidates[0].trust.status, 'current');
 const baseline = await call('get_memory_changes', { collection: 'shared' });
 await set('plain', 'Fictional updated fact.');
 const changes = await call('get_memory_changes', { collection: 'shared', cursor: baseline.next_cursor });
 assert.equal(changes.changes[0].status, 'current');
 assert.equal(changes.changes[0].trust.version, 2);
 const single = JSON.parse((await rpc('resources/read', { uri: 'memory://shared/plain' })).result.contents[0].text);
 assert.equal(single.trust.signature.status, 'unsigned');
 const collectionMd = (await rpc('resources/read', { uri: 'memory://shared' })).result.contents[0].text;
 assert.match(collectionMd, /- status: current/);
 const prompt = (await rpc('prompts/get', { name: 'memory-context', arguments: {} })).result.messages[0].content.text;
 assert.match(prompt, /Fictional updated fact/);

 await set('target', 'Fictional target fact.');
 await set('with-evidence', 'Fictional evidenced fact.', {
  links: [{ target_id: 'target', type: 'depends_on' }],
  witnesses: [{ kind: 'fact_version', fact_id: 'target', version: 1 }]
 });
 const evidenced = await call('get_fact', { collection: 'shared', id: 'with-evidence' });
 assert.equal(evidenced.trust.evidence.status, 'checked');
 assert.equal(evidenced.trust.evidence.declared_links, 1);
 assert.equal(evidenced.trust.evidence.declared_witnesses, 1);
 assert.equal(evidenced.trust.evidence.drifted, false);
 assert.equal(evidenced.trust.trusted, false, 'unsigned is still not trusted even when evidence is checked');

 await set('workspace-evidence', 'Fictional workspace witness fact.', { witnesses: [{ kind: 'file_exists', path: 'docs/guide.md' }] });
 const workspace = await call('get_fact', { collection: 'shared', id: 'workspace-evidence' });
 assert.equal(workspace.trust.evidence.status, 'not_checked');
 assert.deepEqual(workspace.trust.evidence.reasons, ['WORKSPACE_UNAVAILABLE']);

 await set('gone', 'Fictional hidden target.');
 await purgeFact(db, ownerPrincipal({ collections: ['shared'] }), { collection: 'shared', fact_id: 'gone' });
 await set('hidden-link', 'Fictional fact with a hidden link.', { links: [{ target_id: 'gone', type: 'contradicts' }] });
 const hidden = await call('get_fact', { collection: 'shared', id: 'hidden-link' });
 assert.equal(hidden.status, 'current');
 assert.equal(hidden.trust.conflict.explicit, false);
 assert.equal(hidden.trust.evidence.status, 'not_checked');
 assert.deepEqual(hidden.trust.evidence.reasons, ['TARGET_NOT_ELIGIBLE']);
 assert.doesNotMatch(JSON.stringify(hidden.trust), /gone/, 'the projection never exposes a hidden target reference');

 await set('target', 'Fictional target fact updated.', {});
 await set('drifted-witness', 'Fictional stale witness fact.', { witnesses: [{ kind: 'fact_version', fact_id: 'target', version: 1 }] });
 const drifted = await call('get_fact', { collection: 'shared', id: 'drifted-witness' });
 assert.equal(drifted.trust.evidence.status, 'checked');
 assert.equal(drifted.trust.evidence.drifted, true);
 assert.deepEqual(drifted.trust.evidence.drift_kinds, ['fact_version']);
});

test('signed facts distinguish unsigned, not_checked and actually verified signatures', async () => {
 await db.close(); db = null;
 await rm(dir, { recursive: true, force: true });
 dir = await mkdtemp(join(tmpdir(), 'trust-signed-'));
 path = join(dir, 'memory.db');
 db = await openLocalDb(path);
 const keysDir = join(dir, 'keys');
 const trustKey = await createLocalKey(db, { keysDir, label: 'trust key' });
 const trustFingerprint = await publicKeyFingerprint(trustKey.public_jwk);
 const signer = await loadLocalSigner({ keysDir });
 await setFactDirect(db, { collection: 'shared', fact_id: 'signed.fact', content: 'Fictional signed fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }), { signer });
 await setFactDirect(db, { collection: 'shared', fact_id: 'unsigned.fact', content: 'Fictional unsigned fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }));

 const off = createLocalContext(db, { client: 'trust-off', collections: ['shared'], attestationMode: 'off' });
 const signedOff = await call('get_fact', { collection: 'shared', id: 'signed.fact' }, off);
 assert.equal(signedOff.trust.signature.status, 'not_checked');
 assert.equal(signedOff.trust.signature.key_id, trustKey.key_id);
 assert.equal(signedOff.trust.signature.key_fingerprint, trustFingerprint, 'even unchecked metadata exposes the full key fingerprint');
 assert.equal(signedOff.trust.trusted, false);
 const unsignedOff = await call('get_fact', { collection: 'shared', id: 'unsigned.fact' }, off);
 assert.equal(unsignedOff.trust.signature.status, 'unsigned');

 const advisory = createLocalContext(db, { client: 'trust-advisory', collections: ['shared'], attestationMode: 'advisory' });
 const verified = await call('get_fact', { collection: 'shared', id: 'signed.fact' }, advisory);
 assert.equal(verified.attestation.status, 'verified');
 assert.equal(verified.trust.signature.status, 'verified');
 assert.equal(verified.trust.signature.key_id, trustKey.key_id);
 assert.equal(verified.trust.signature.key_fingerprint, trustFingerprint, 'A-4: verified signatures expose the full public-key fingerprint');
 assert.equal(verified.trust.anchored, false, 'database-local key is not an external anchor');
 assert.equal(verified.trust.signature.anchored, false);
 assert.equal(verified.trust.trusted, false, 'a verified signature without checked evidence is not fully trusted');
 await setFactDirect(db, { collection: 'shared', fact_id: 'evidence.target', content: 'Fictional evidence target.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }), { signer });
 await setFactDirect(db, { collection: 'shared', fact_id: 'signed.evidence', content: 'Fictional signed evidenced fact.', source: 'fictional', witnesses: [{ kind: 'fact_version', fact_id: 'evidence.target', version: 1 }] }, ownerPrincipal({ collections: ['shared'] }), { signer });
 const fullyVerified = await call('get_fact', { collection: 'shared', id: 'signed.evidence' }, advisory);
 assert.equal(fullyVerified.trust.signature.status, 'verified');
 assert.equal(fullyVerified.trust.evidence.status, 'checked');
 assert.equal(fullyVerified.trust.conflict.explicit, false);
 assert.equal(fullyVerified.trust.trusted, true);

 const row = db.raw.prepare('SELECT payload_json FROM memory_versions WHERE fact_id=?').get('signed.fact');
 db.raw.prepare('UPDATE memory_versions SET payload_json=? WHERE fact_id=?').run(JSON.stringify({ ...JSON.parse(row.payload_json), content: 'Fictional altered fact.' }), 'signed.fact');
 const tampered = await call('get_fact', { collection: 'shared', id: 'signed.fact' }, advisory);
 assert.equal(tampered.attestation.status, 'tampered');
 assert.equal(tampered.trust.signature.status, 'tampered');
 assert.equal(tampered.trust.trusted, false);
 assert.doesNotMatch(JSON.stringify(tampered), /"status":"verified"/);
 const strict = createLocalContext(db, { client: 'trust-strict', collections: ['shared'], attestationMode: 'strict' });
 const blocked = await call('get_fact', { collection: 'shared', id: 'signed.fact' }, strict);
 assert.equal(blocked.isError, true);
 assert.equal(blocked.error, 'TAMPERED_RECORD');
});

test('local default attestation mode is advisory when keys exist; explicit off overrides and strict is never downgraded', async () => {
 const keysDir = join(dir, 'keys');
 const defaultKey = await createLocalKey(db, { keysDir, label: 'default advisory key' });
 const signer = await loadLocalSigner({ keysDir });
 await setFactDirect(db, { collection: 'shared', fact_id: 'default.signed', content: 'Fictional default signed fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }), { signer });
 await setFactDirect(db, { collection: 'shared', fact_id: 'default.unsigned', content: 'Fictional default unsigned fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }));
 const implicit = createLocalContext(db, { client: 'trust-default', collections: ['shared'] });
 assert.equal(implicit.attestationMode, 'advisory');
 const signed = await call('get_fact', { collection: 'shared', id: 'default.signed' }, implicit);
 assert.equal(signed.attestation.status, 'verified');
 assert.equal(signed.trust.signature.status, 'verified');
 const unsigned = await call('get_fact', { collection: 'shared', id: 'default.unsigned' }, implicit);
 assert.equal(unsigned.isError, false);
 assert.equal(unsigned.attestation.status, 'unsigned');
 assert.equal(unsigned.trust.signature.status, 'unsigned');
 const off = createLocalContext(db, { client: 'trust-off-explicit', collections: ['shared'], attestationMode: 'off' });
 assert.equal(off.attestationMode, 'off');
 const offSigned = await call('get_fact', { collection: 'shared', id: 'default.signed' }, off);
 assert.equal(offSigned.attestation, undefined);
 assert.equal(offSigned.trust.signature.status, 'not_checked');
 const strict = createLocalContext(db, { client: 'trust-strict', collections: ['shared'], attestationMode: 'strict' });
 assert.equal(strict.attestationMode, 'strict');
 const blocked = await call('get_fact', { collection: 'shared', id: 'default.unsigned' }, strict);
 assert.equal(blocked.isError, true);
 assert.equal(blocked.error, 'TAMPERED_RECORD');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'default.signed' }, strict)).attestation.status, 'verified');

 // A-1: revoking the only key must not silently turn verification off.
 await revokeLocalKey(db, { keysDir, keyId: defaultKey.key_id });
 const afterRevoke = createLocalContext(db, { client: 'trust-after-revoke', collections: ['shared'] });
 assert.equal(afterRevoke.attestationMode, 'advisory');
 const oldSigned = await call('get_fact', { collection: 'shared', id: 'default.signed' }, afterRevoke);
 assert.equal(oldSigned.attestation.status, 'verified', 'valid history at cutoff stays verified');
 const stillUnsigned = await call('get_fact', { collection: 'shared', id: 'default.unsigned' }, afterRevoke);
 assert.equal(stillUnsigned.attestation.status, 'unsigned');
 assert.equal(createLocalContext(db, { client: 'trust-off-explicit', collections: ['shared'], attestationMode: 'off' }).attestationMode, 'off');
 assert.equal(createLocalContext(db, { client: 'trust-strict', collections: ['shared'], attestationMode: 'strict' }).attestationMode, 'strict');
});

test('advisory default survives orphan attestations without key rows and storage errors never downgrade to off', async () => {
 const orphanDir = await mkdtemp(join(tmpdir(), 'trust-orphan-'));
 const orphanPath = join(orphanDir, 'memory.db');
 const orphanDb = await openLocalDb(orphanPath);
 try {
  const keysDir = join(orphanDir, 'keys');
  const key = await createLocalKey(orphanDb, { keysDir, label: 'orphan key' });
  const signer = await loadLocalSigner({ keysDir });
  await setFactDirect(orphanDb, { collection: 'shared', fact_id: 'orphan.fact', content: 'Fictional orphan attestation.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }), { signer });
  orphanDb.raw.exec('PRAGMA foreign_keys=OFF');
  orphanDb.raw.prepare('DELETE FROM memory_attestation_revocation_thresholds WHERE owner_id=?').run('local-owner');
  orphanDb.raw.prepare('DELETE FROM memory_attestation_key_revocations WHERE owner_id=?').run('local-owner');
  orphanDb.raw.prepare('DELETE FROM memory_attestation_keys WHERE owner_id=?').run('local-owner');
  assert.equal(orphanDb.raw.prepare('SELECT COUNT(*) n FROM memory_attestation_keys').get().n, 0);
  assert.ok(orphanDb.raw.prepare('SELECT COUNT(*) n FROM memory_receipt_attestations').get().n > 0);
  const orphanContext = createLocalContext(orphanDb, { client: 'orphan-test', collections: ['shared'] });
  assert.equal(orphanContext.attestationMode, 'advisory');
 } finally { orphanDb.close(); await rm(orphanDir, { recursive: true, force: true }); }
 const failing = { raw: { prepare() { throw new Error('simulated storage I/O failure'); } } };
 const failingContext = createLocalContext(failing, { client: 'failing-test', collections: ['shared'] });
 assert.equal(failingContext.attestationMode, 'advisory', 'storage error must not downgrade default verification to off');
});

test('CLI serve defaults to local advisory when keys exist, honors explicit off, and keeps strict strict', async () => {
 const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
 const keysDir = join(dir, 'keys');
 await createLocalKey(db, { keysDir, label: 'cli default key' });
 const signer = await loadLocalSigner({ keysDir });
 await setFactDirect(db, { collection: 'shared', fact_id: 'cli.signed', content: 'Fictional CLI signed fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }), { signer });
 await setFactDirect(db, { collection: 'shared', fact_id: 'cli.unsigned', content: 'Fictional CLI unsigned fact.', source: 'fictional' }, ownerPrincipal({ collections: ['shared'] }));
 db.close(); db = null;
 const input = (fact_id) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: fact_id } } }) + '\n';
 const run = (args, extraEnv = {}) => spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'serve', '--db', path, '--keys-dir', keysDir, ...args], {
  input: input('cli.signed') + input('cli.unsigned'), encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: dir, ...extraEnv }
 });
 const parseLines = out => out.trim().split('\n').map(line => JSON.parse(line));
 const defaultRun = run([]);
 assert.equal(defaultRun.status, 0, defaultRun.stderr);
 const [defaultSigned, defaultUnsigned] = parseLines(defaultRun.stdout);
 assert.equal(defaultSigned.result.structuredContent.attestation.status, 'verified');
 assert.equal(defaultSigned.result.structuredContent.trust.signature.status, 'verified');
 assert.equal(defaultUnsigned.result.isError, false);
 assert.equal(defaultUnsigned.result.structuredContent.attestation.status, 'unsigned');
 assert.match(defaultRun.stderr, /attestation mode: advisory/);
 const offRun = run(['--attestation', 'off']);
 assert.equal(offRun.status, 0, offRun.stderr);
 assert.match(offRun.stderr, /attestation verification disabled by --attestation/);
 assert.match(offRun.stderr, /attestation mode: off \(--attestation\)/);
 const [offSigned] = parseLines(offRun.stdout);
 assert.equal(offSigned.result.structuredContent.attestation, undefined);
 assert.equal(offSigned.result.structuredContent.trust.signature.status, 'not_checked');
 const envOffRun = run([], { SHARED_MEMORY_ATTESTATION: 'off' });
 assert.equal(envOffRun.status, 0, envOffRun.stderr);
 assert.match(envOffRun.stderr, /attestation verification disabled by SHARED_MEMORY_ATTESTATION/);
 const strictRun = run(['--strict']);
 assert.equal(strictRun.status, 0, strictRun.stderr);
 const [strictSigned, strictUnsigned] = parseLines(strictRun.stdout);
 assert.equal(strictSigned.result.structuredContent.attestation.status, 'verified');
 assert.equal(strictUnsigned.result.structuredContent.error, 'TAMPERED_RECORD');
});

test('explicit conflicts are bidirectional, pending changes nothing, and all current-text MCP surfaces show contested', async () => {
 await set('a', 'Aurora deploys on Workers.');
 const baseline = await call('get_memory_changes', { collection: 'shared' });
 const pendingB = await propose('b', 'Aurora deploys on a VPS.', { links: [{ target_id: 'a', type: 'contradicts' }] });
 assert.equal(pendingB.status, 'pending');
 assert.deepEqual(pendingB.suggestions.explicit_conflicts, [{ type: 'contradicts', direction: 'outgoing', target_id: 'a', target_version: 1 }]);
 const again = await propose('b', 'Aurora deploys on a VPS.', { links: [{ target_id: 'a', type: 'contradicts' }] });
 assert.equal(again.proposal_id, pendingB.proposal_id);
 assert.equal(again.digest, pendingB.digest, 'advisory conflict detection does not change idempotency');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'a' })).status, 'current', 'a pending proposal never changes the state of an approved fact');

 const pending = await listPending(db, ownerPrincipal({ collections: ['shared'] }));
 assert.equal(pending.length, 1);
 assert.deepEqual(pending[0].explicit_conflicts, [{ type: 'contradicts', direction: 'outgoing', target_id: 'a', target_version: 1 }]);
 assert.match(describe(pending[0]), /explicit conflicts if approved/);
 const inbox = await inboxModel(db, ownerPrincipal({ collections: ['shared'] }), { collection: 'shared' });
 assert.deepEqual(inbox.items[0].suggestions.explicit_conflicts, [{ type: 'contradicts', direction: 'outgoing', target_id: 'a', target_version: 1 }]);

 assert.equal(await approve(db, pending[0]), 'saved');
 const a = await call('get_fact', { collection: 'shared', id: 'a' });
 const b = await call('get_fact', { collection: 'shared', id: 'b' });
 assert.equal(a.status, 'contested');
 assert.equal(b.status, 'contested');
 assert.deepEqual(a.trust.conflict.relations.map(r => [r.type, r.direction, r.other_id, r.other_version]), [['contradicts', 'incoming', 'b', 1]]);
 assert.deepEqual(b.trust.conflict.relations.map(r => [r.type, r.direction, r.other_id, r.other_version]), [['contradicts', 'outgoing', 'a', 1]]);
 assert.equal(a.trust.trusted, false);

 const listed = await call('list_facts', { collection: 'shared' });
 assert.ok(listed.facts.every(f => f.status === 'contested'));
 const searched = await call('search_facts', { collection: 'shared', query: 'Aurora deploys', mode: 'lexical' });
 assert.ok(searched.candidates.length >= 2 && searched.candidates.every(f => f.status === 'contested'));
 const changes = await call('get_memory_changes', { collection: 'shared', cursor: baseline.next_cursor });
 const changed = changes.changes.find(c => c.id === 'b');
 assert.equal(changed.status, 'contested');
 assert.equal(changed.trust.conflict.explicit, true);
 const single = JSON.parse((await rpc('resources/read', { uri: 'memory://shared/a' })).result.contents[0].text);
 assert.equal(single.status, 'contested');
 const collectionMd = (await rpc('resources/read', { uri: 'memory://shared' })).result.contents[0].text;
 assert.match(collectionMd, /- status: contested \(explicit conflict: contradicts incoming b \(v1\)\)/);
 const prompt = (await rpc('prompts/get', { name: 'memory-context', arguments: {} })).result.messages[0].content.text;
 const data = JSON.parse(prompt.split('<shared_memory_data collection="shared">')[1].split('</shared_memory_data>')[0]);
 assert.equal(data.find(f => f.id === 'a').status, 'contested');
 assert.equal(data.find(f => f.id === 'b').trust.conflict.explicit, true);

 // Supersedes while both facts are eligible is explicit too, and bidirectional on read.
 await set('old', 'Fictional old value.');
 await set('new', 'Fictional new value.', { links: [{ target_id: 'old', type: 'supersedes' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'old' })).status, 'contested');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'new' })).status, 'contested');

 // A later pending proposal does not change existing read state.
 await propose('c', 'Fictional third claim.', { links: [{ target_id: 'a', type: 'contradicts' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'a' })).status, 'contested');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'c' })).error, 'NOT_FOUND');
});

test('resolution uses normal owner-approved versioned changes, deletions or explicit link edits', async () => {
 await set('a', 'Fictional claim A.');
 await set('b', 'Fictional claim B.', { links: [{ target_id: 'a', type: 'contradicts' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'a' })).status, 'contested');

 // 1. Normal proposal + owner approval: new version removes the link (links: []).
 const update = await propose('b', 'Fictional claim B.', { expected_version: 1, links: [] });
 assert.equal(update.status, 'pending');
 const pending = (await listPending(db, ownerPrincipal({ collections: ['shared'] }))).find(p => p.command.fact_id === 'b');
 assert.deepEqual(pending.explicit_conflicts, []);
 assert.equal(await approve(db, pending), 'saved');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'a' })).status, 'current');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'b' })).status, 'current');

 // 2. Owner Studio edit changes links via JSON field (same versioned ledger path).
 await set('c', 'Fictional claim C.');
 await set('d', 'Fictional claim D.', { links: [{ target_id: 'c', type: 'contradicts' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'c' })).status, 'contested');
 const studio = await saveFactDirect(db, ownerPrincipal({ collections: ['shared'] }), {
  collection: 'shared', fact_id: 'd', expected_version: 1, content: 'Fictional claim D.', source: 'fictional owner studio', links: '[]'
 });
 assert.equal(studio.ok, true);
 assert.equal(studio.version, 2);
 assert.equal((await call('get_fact', { collection: 'shared', id: 'c' })).status, 'current');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'd' })).status, 'current');
 const badLinks = await saveFactDirect(db, ownerPrincipal({ collections: ['shared'] }), {
  collection: 'shared', fact_id: 'd', expected_version: 2, content: 'Fictional claim D.', links: '{bad json'
 });
 assert.equal(badLinks.ok, false);
 assert.equal(badLinks.code, 'INVALID_LINKS');
 assert.equal(badLinks.field, 'links');

 // 3. Normal deletion removes the target from eligibility; the deleted fact never leaks through the bundle.
 await set('e', 'Fictional claim E.');
 await set('f', 'Fictional claim F.', { links: [{ target_id: 'e', type: 'supersedes' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'e' })).status, 'contested');
 const removal = await proposeFact(db, assistantPrincipal({ collections: ['shared'] }), {
  collection: 'shared', fact_id: 'e', operation: 'delete', expected_version: 1
 });
 await approveAndWrite(db, ownerPrincipal({ collections: ['shared'] }), {
  collection: 'shared', items: [{ proposal_id: removal.proposal_id, expected_digest: removal.digest }]
 });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'f' })).status, 'current');
 assert.equal((await call('get_fact', { collection: 'shared', id: 'e' })).error, 'NOT_FOUND');
});

test('proposal/review detection catches reverse links and ignores hidden targets without changing state', async () => {
 await set('existing', 'Fictional existing fact.', { links: [{ target_id: 'future', type: 'contradicts' }] });
 assert.equal((await call('get_fact', { collection: 'shared', id: 'existing' })).status, 'current');
 const pendingFuture = await propose('future', 'Fictional future fact.');
 assert.deepEqual(pendingFuture.suggestions.explicit_conflicts, [{ type: 'contradicts', direction: 'incoming', target_id: 'existing', target_version: 1 }]);
 assert.equal((await call('get_fact', { collection: 'shared', id: 'existing' })).status, 'current');

 await set('secret.target', 'Fictional hidden text.');
 await purgeFact(db, ownerPrincipal({ collections: ['shared'] }), { collection: 'shared', fact_id: 'secret.target' });
 const hiddenProposal = await propose('unrelated.new', 'Fictional unrelated claim.', { links: [{ target_id: 'secret.target', type: 'contradicts' }] });
 assert.equal(hiddenProposal.suggestions, undefined);
 assert.doesNotMatch(JSON.stringify(hiddenProposal.suggestions ?? {}), /secret\.target/);

 await set('foreign', 'Fictional foreign collection fact.', {}, 'other');
 const foreignProposal = await propose('shared.link', 'Fictional linked claim.', { links: [{ target_id: 'foreign', type: 'contradicts' }] });
 assert.equal(foreignProposal.suggestions, undefined);
 assert.doesNotMatch(JSON.stringify(foreignProposal.suggestions ?? {}), /foreign/);
});

test('as_of reads keep explicit conflict detection inside the requested temporal snapshot', async () => {
 const T1 = Date.UTC(2026, 0, 1), T2 = Date.UTC(2026, 0, 2);
 const owner = ownerPrincipal({ collections: ['shared'] });
 const writer = assistantPrincipal({ collections: ['shared'] });
 const save = async (request_id, fact_id, expected_version, content, extra = {}) => {
  const p = await proposeFact(db, writer, { collection: 'shared', request_id, fact_id, operation: 'put', expected_version, content, source: 'fictional', observed_at: '2020-01-01', valid_from: '2020-01-01', ...extra });
  await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
 };
 await save('alpha-v1', 'alpha', 0, 'Fictional alpha version one.');
 db.raw.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE fact_id=? AND version=1').run(T1, 'alpha');
 await save('beta-v1', 'beta', 0, 'Fictional beta version one.');
 db.raw.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE fact_id=? AND version=1').run(T1, 'beta');
 await save('alpha-v2', 'alpha', 1, 'Fictional alpha version two.', { links: [{ target_id: 'beta', type: 'contradicts' }] });
 db.raw.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE fact_id=? AND version=2').run(T2, 'alpha');

 assert.equal((await call('get_fact', { collection: 'shared', id: 'alpha' })).status, 'contested');
 const before = await call('get_fact', { collection: 'shared', id: 'alpha', valid_at: '2026-06-01', recorded_at: new Date(T1).toISOString() });
 assert.equal(before.version, 1);
 assert.equal(before.status, 'historical');
 assert.equal(before.trust.conflict.explicit, false);
 assert.ok(before.trust.validity.as_of);
 const after = await call('get_fact', { collection: 'shared', id: 'alpha', valid_at: '2026-06-01', recorded_at: new Date(T2).toISOString() });
 assert.equal(after.version, 2);
 assert.equal(after.status, 'contested');
 assert.deepEqual(after.trust.conflict.relations.map(r => [r.type, r.direction, r.other_id]), [['contradicts', 'outgoing', 'beta']]);
 const listed = await call('list_facts', { collection: 'shared', valid_at: '2026-06-01', recorded_at: new Date(T1).toISOString() });
 assert.equal(listed.facts.find(f => f.id === 'alpha').status, 'historical');
 assert.equal(listed.facts.find(f => f.id === 'alpha').trust.conflict.explicit, false);
});

test('trust projection adds a bounded number of batch queries independent of fact count', async () => {
 for (let i = 0; i < 25; i++) await set(`bulk.${i}`, `Fictional bulk fact ${i}.`);
 let queries = 0;
 const original = db.prepare.bind(db);
 db.prepare = sql => { queries++; return original(sql); };
 try {
  const listed = await call('list_facts', { collection: 'shared', limit: 50 });
  assert.equal(listed.facts.length, 25);
  assert.ok(listed.facts.every(f => f.trust && f.status === 'current'));
  const listQueries = queries;
  queries = 0;
  await call('get_fact', { collection: 'shared', id: 'bulk.0' });
  const getQueries = queries;
  assert.ok(listQueries <= 6, `list_facts used ${listQueries} queries`);
  assert.ok(getQueries <= 6, `get_fact used ${getQueries} queries`);
 } finally { db.prepare = original; }
});

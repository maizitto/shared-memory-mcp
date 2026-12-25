/** Signed receipt delta sync: A -> B, tamper refusal, conflict proposals, purge tombstones. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalDb } from '../../local/db.mjs';
import {
  proposeFact, approveProposal, commitProposal, getFact, MemoryError,
} from '../../src/memory/ledger.mjs';
import { purgeFact, exportCollection } from '../../src/memory/retention.mjs';
import { exportVerifiableCollection, restoreVerifiableCollection } from '../../src/memory/recovery/verifiable.mjs';
import { proposeReconcileFromSource } from '../../src/memory/reconciliation.mjs';
import {
  generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, attachPurgeAttestation, verifyCollectionChain,
} from '../../src/memory/attestation.mjs';
import { pullSignedDelta, pushSignedDelta, fitSyncBundleToBodyLimit, MAX_SYNC_BODY_BYTES } from '../../local/sync.mjs';
import { SYNC_BUNDLE_FORMAT, exportSignedDelta, applySignedDelta } from '../../src/memory/sync.mjs';

const OWNER = 'owner-demo', COL = 'shared';
const error = code => e => e instanceof MemoryError && e.code === code;
const WRITER = { owner_id: OWNER, subject: 'client-writer', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const REVIEWER = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:approve', 'memory:purge'] };

let kp, signedAt, open = [];

async function createDb() {
  const db = await new LocalDb(':memory:').init();
  await registerOwnerKey(db, REVIEWER, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional sync key' }, 500);
  open.push(db);
  return db;
}

const put = (request_id, fact_id, content, expected_version = 0) => ({
  collection: COL, request_id, fact_id, operation: 'put', expected_version,
  content, source: 'fictional-sync-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z',
});
const del = (request_id, fact_id, expected_version) => ({ collection: COL, request_id, fact_id, operation: 'delete', expected_version });

async function writeSigned(db, command) {
  const p = await proposeFact(db, WRITER, command);
  await approveProposal(db, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, WRITER, { collection: COL, proposal_id: p.proposal_id }, command.operation);
  await attachReceiptAttestation(db, {
    owner_id: OWNER, collection_id: COL, request_id: command.request_id,
    key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt,
  });
}

async function purgeSigned(db, fact_id) {
  await purgeFact(db, REVIEWER, { collection: COL, fact_id });
  return attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
}

const tableCount = (db, table) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const state = db => ({
  facts: tableCount(db, 'memory_facts'), versions: tableCount(db, 'memory_versions'),
  receipts: tableCount(db, 'memory_receipts'), attestations: tableCount(db, 'memory_receipt_attestations'),
  proposals: tableCount(db, 'memory_proposals'),
});

beforeEach(async () => {
  kp = await generateOwnerKeyPair();
  signedAt = 1000;
  open = [];
});
afterEach(() => { for (const db of open) db.close(); });

test('delta sync A -> B applies create/update/delete, verifies the chain on B and replays idempotently', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha note.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta note.'));
  await writeSigned(A, put('r3', 'fact-a', 'Fictional alpha note, revised.', 1));
  await writeSigned(A, del('r4', 'fact-b', 1));

  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.equal(SYNC_BUNDLE_FORMAT, 'shared-memory-signed-delta-v1');
  assert.equal(bundle.format, SYNC_BUNDLE_FORMAT);
  assert.equal(bundle.owner_id, OWNER);
  assert.equal(bundle.collection, COL);
  assert.equal(bundle.since_seq, 0);
  assert.equal(bundle.last_seq, 4);
  assert.equal(bundle.has_more, false);
  assert.equal(bundle.entries.length, 4);
  assert.deepEqual(bundle.entries.map(e => e.seq), [1, 2, 3, 4]);
  assert.equal(bundle.keys.length, 1);
  assert.equal(bundle.keys[0].key_id, kp.key_id);
  assert.equal(bundle.tip_hash, bundle.entries[3].chain_hash);

  const result = await applySignedDelta(B, REVIEWER, bundle);
  assert.deepEqual(result, { ok: true, applied: 4, skipped: 0, conflicts: 0, conflict_proposals: [], last_seq: 4 });

  const alpha = await getFact(B, WRITER, { collection: COL, id: 'fact-a' });
  assert.equal(alpha.version, 2);
  assert.equal(alpha.content, 'Fictional alpha note, revised.');
  await assert.rejects(getFact(B, WRITER, { collection: COL, id: 'fact-b' }), error('NOT_FOUND'));

  const chainB = await verifyCollectionChain(B, OWNER, COL);
  assert.equal(chainB.ok, true);
  assert.equal(chainB.status, 'verified');
  assert.equal(chainB.verified_count, 4);
  assert.equal(chainB.tip_seq, 4);
  assert.equal(chainB.tip_hash, bundle.tip_hash);

  const before = state(B);
  const replay = await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, 0);
  assert.equal(replay.skipped, 4);
  assert.equal(replay.conflicts, 0);
  assert.deepEqual(state(B), before);

  // Paged delta exported with limit 2 applies cleanly page by page to a fresh database.
  const B2 = await createDb();
  const p1 = await exportSignedDelta(A, REVIEWER, { collection: COL, limit: 2 });
  assert.equal(p1.entries.length, 2);
  assert.equal(p1.has_more, true);
  assert.equal(p1.last_seq, 2);
  const p2 = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: p1.last_seq, limit: 2 });
  assert.equal(p2.entries.length, 2);
  assert.equal(p2.has_more, false);
  assert.equal(p2.last_seq, 4);
  assert.equal((await applySignedDelta(B2, REVIEWER, p1)).applied, 2);
  assert.equal((await applySignedDelta(B2, REVIEWER, p2)).applied, 2);
  assert.equal((await verifyCollectionChain(B2, OWNER, COL)).status, 'verified');
});

test('tampered bundles are refused before any write: payload, signature and unknown key', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha note.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta note.'));
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  const empty = state(B);

  const tamperedPayload = structuredClone(bundle);
  tamperedPayload.entries[0].version_row.payload_json = tamperedPayload.entries[0].version_row.payload_json.replace('alpha', 'forged');
  await assert.rejects(applySignedDelta(B, REVIEWER, tamperedPayload), error('SYNC_TAMPERED'));
  assert.deepEqual(state(B), empty);

  const badSignature = structuredClone(bundle);
  const sig = badSignature.entries[0].attestation.signature_b64;
  badSignature.entries[0].attestation.signature_b64 = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  await assert.rejects(applySignedDelta(B, REVIEWER, badSignature), error('SYNC_TAMPERED'));
  assert.deepEqual(state(B), empty);

  const unknownKey = structuredClone(bundle);
  unknownKey.entries[0].attestation.key_id = 'k-000000000000000000000000';
  await assert.rejects(applySignedDelta(B, REVIEWER, unknownKey), error('SYNC_UNTRUSTED_KEY'));
  assert.deepEqual(state(B), empty);

  const brokenChain = structuredClone(bundle);
  brokenChain.entries[1].prev_hash = 'f'.repeat(64);
  await assert.rejects(applySignedDelta(B, REVIEWER, brokenChain), error('SYNC_TAMPERED'));
  assert.deepEqual(state(B), empty);

  const wrongRoute = await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(wrongRoute.applied, 2);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
});

test('concurrent divergence on the same fact creates a pending sync-conflict proposal without silent overwrite', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('seed-1', 'fact-a', 'Fictional shared base.'));
  const seed = await exportSignedDelta(A, REVIEWER, { collection: COL });
  await applySignedDelta(B, REVIEWER, seed);

  await writeSigned(A, put('a-update', 'fact-a', 'Fictional remote v2.', 1));
  await writeSigned(B, put('b-update', 'fact-a', 'Fictional local v2.', 1));

  const delta = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 1 });
  assert.equal(delta.entries.length, 1);
  assert.equal(delta.entries[0].seq, 2);

  const result = await applySignedDelta(B, REVIEWER, delta);
  assert.equal(result.ok, true);
  assert.equal(result.applied, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.conflicts, 1);
  assert.equal(result.conflict_proposals.length, 1);

  const local = await getFact(B, WRITER, { collection: COL, id: 'fact-a' });
  assert.equal(local.version, 2);
  assert.equal(local.content, 'Fictional local v2.');

  const proposal = B.raw.prepare("SELECT * FROM memory_proposals WHERE creator='sync:conflict'").get();
  assert.ok(proposal);
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.expected_version, 2);
  assert.equal(proposal.fact_id, 'fact-a');
  assert.ok(proposal.request_id.startsWith('sync-conflict-'));
  const payload = JSON.parse(proposal.payload_json);
  assert.equal(payload.content, 'Fictional remote v2.');
  assert.equal(payload.expected_version, 2);
  assert.equal(proposal.id, result.conflict_proposals[0].proposal_id);

  const chainB = await verifyCollectionChain(B, OWNER, COL);
  assert.equal(chainB.status, 'verified');
  assert.equal(chainB.verified_count, 2);
});

test('purged facts travel as redacted receipts plus a signed purge event, with no payload text', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('secret-1', 'fact-secret', 'Fictional purged secret.'));
  await purgeSigned(A, 'fact-secret');

  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.deepEqual(bundle.entries.map(e => [e.kind, e.seq]), [['receipt', 1], ['purge', 2]]);
  const [receiptEntry, purgeEntry] = bundle.entries;
  assert.equal(receiptEntry.purged, true);
  assert.equal(receiptEntry.version_row, null);
  assert.equal(receiptEntry.receipt.digest, 'purged');
  assert.equal(purgeEntry.purge.fact_id, 'fact-secret');
  assert.equal(purgeEntry.purge.last_version, 1);
  assert.ok(!JSON.stringify(bundle).includes('Fictional purged secret'));

  const result = await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(result.applied, 2);
  const chain = await verifyCollectionChain(B, OWNER, COL);
  assert.equal(chain.ok, true);
  assert.equal(chain.status, 'verified');
  assert.equal(chain.purged_count, 1);
  assert.deepEqual(chain.links.map(l => l.status), ['purged_tombstone', 'purge_event']);
  await assert.rejects(getFact(B, WRITER, { collection: COL, id: 'fact-secret' }), error('NOT_FOUND'));
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM memory_versions WHERE fact_id='fact-secret'").get().n, 0);
  assert.equal(B.raw.prepare("SELECT deleted FROM memory_facts WHERE id='fact-secret'").get().deleted, 1);
  assert.ok(B.raw.prepare("SELECT 1 FROM memory_purges WHERE fact_id='fact-secret'").get());
  assert.ok(B.raw.prepare("SELECT 1 FROM memory_purge_attestations WHERE fact_id='fact-secret'").get());
  assert.ok(!JSON.stringify(B.raw.prepare('SELECT payload_json FROM memory_versions').all()).includes('Fictional purged secret'));
  assert.equal((await applySignedDelta(B, REVIEWER, bundle)).skipped, 2); // idempotent replay
});

test('C1: an unsigned tombstone is refused and nothing is deleted', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('secret-1', 'fact-secret', 'Fictional purged secret.'));
  await writeSigned(A, put('keep-1', 'fact-keep', 'Fictional kept note.'));
  await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }));
  await purgeFact(A, REVIEWER, { collection: COL, fact_id: 'fact-secret' }); // purged at the source, never signed
  const unsigned = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.ok(unsigned.entries.every(e => e.kind === 'receipt'));
  assert.ok(unsigned.entries.some(e => e.purged));
  const before = state(B);
  await assert.rejects(applySignedDelta(B, REVIEWER, unsigned), error('SYNC_UNAUTHENTICATED_PURGE'));
  assert.deepEqual(state(B), before);
  assert.equal((await getFact(B, WRITER, { collection: COL, id: 'fact-secret' })).content, 'Fictional purged secret.');
  // a hand-forged purge event is refused as tampered and deletes nothing
  const forged = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 2 });
  assert.equal(forged.entries.length, 0);
  await purgeSigned(A, 'fact-secret');
  const delta = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 2 });
  assert.equal(delta.entries[0].kind, 'purge');
  const wrongFact = structuredClone(delta); wrongFact.entries[0].purge.fact_id = 'fact-keep';
  await assert.rejects(applySignedDelta(B, REVIEWER, wrongFact), error('SYNC_TAMPERED'));
  const retimed = structuredClone(delta); retimed.entries[0].attestation.signed_at_ms += 1;
  await assert.rejects(applySignedDelta(B, REVIEWER, retimed), error('SYNC_TAMPERED'));
  assert.deepEqual(state(B), before);
  // the receiver needs memory:purge, not only approve
  const approveOnly = { ...REVIEWER, scopes: ['memory:read', 'memory:approve'] };
  await assert.rejects(applySignedDelta(B, approveOnly, delta), error('FORBIDDEN'));
  assert.deepEqual(state(B), before);
});

test('H1: a replica already at seq 1 receives the signed purge (seq 2) and converges to zero versions', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  assert.equal((await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }))).applied, 1);
  assert.equal(tableCount(B, 'memory_versions'), 1);
  const p = await purgeSigned(A, 'demo');
  assert.equal(p.seq, 2);
  const delta = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 1 });
  assert.equal(delta.entries.length, 1);
  assert.equal(delta.entries[0].kind, 'purge');
  assert.equal(delta.entries[0].seq, 2);
  const result = await applySignedDelta(B, REVIEWER, delta);
  assert.equal(result.applied, 1);
  assert.equal(result.last_seq, 2);
  assert.equal(tableCount(B, 'memory_versions'), 0);
  assert.equal(B.raw.prepare("SELECT deleted FROM memory_facts WHERE id='demo'").get().deleted, 1);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
  // a full replay from 0 (redacted receipt vs the real one B had) stays idempotent
  const full = await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }));
  assert.equal(full.applied, 0);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
});

test('M04: a page must start at since_seq + 1; M02: a replay with different receipt fields is a conflict', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  const skipped = structuredClone(bundle); skipped.since_seq = 1;
  await assert.rejects(applySignedDelta(B, REVIEWER, skipped), error('SYNC_TAMPERED'));
  await applySignedDelta(B, REVIEWER, bundle);
  B.raw.prepare("UPDATE memory_receipts SET actor='other-actor' WHERE request_id='r1'").run();
  await assert.rejects(applySignedDelta(B, REVIEWER, bundle), error('SYNC_CONFLICT'));
});

test('M01: a conflict stops the page; independent writes on different ids compete for a seq without breaking the local chain', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('a-1', 'fact-a', 'Fictional alpha remote.'));
  await writeSigned(B, put('b-1', 'fact-b', 'Fictional beta local.'));
  const result = await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }));
  assert.equal(result.conflicts, 1);
  assert.equal(result.applied, 0);
  assert.equal(result.halted_at_seq, 1);
  assert.equal(result.last_seq, 0);
  assert.equal(B.raw.prepare("SELECT COUNT(*) n FROM memory_facts WHERE id='fact-a'").get().n, 0);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
});

test('signed delta module is Worker-safe: no Node built-in imports', () => {
  const src = readFileSync(new URL('../../src/memory/sync.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /node:|Buffer|require\(/);
});

test('M03/H2 client: the response limit counts real bytes and the owner id option scopes the pull', async () => {
  const B = await createDb();
  const huge = new Response('"' + 'é'.repeat(5 * 1024 * 1024) + '"', { status: 200, headers: { 'content-type': 'application/json' } }); // 5M UTF-16 units, 10 MiB of bytes
  await assert.rejects(pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, fetchImpl: async () => huge }), error('SYNC_REMOTE_ERROR'));
  const empty = { format: SYNC_BUNDLE_FORMAT, owner_id: 'github-1', collection: COL, since_seq: 0, last_seq: 0, tip_hash: '0'.repeat(64), has_more: false, keys: [], entries: [] };
  const ok = await pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: 'github-1',
    fetchImpl: async () => new Response(JSON.stringify(empty), { headers: { 'content-type': 'application/json' } }) });
  assert.equal(ok.applied, 0);
  await assert.rejects(pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER,
    fetchImpl: async () => new Response(JSON.stringify(empty)) }), error('SYNC_TAMPERED')); // without ownerId the bundle's owner does not match
});

const jsonFrom = async (db, since_seq, limit) => new Response(JSON.stringify(await exportSignedDelta(db, REVIEWER, { collection: COL, since_seq, limit })));
const pullFrom = (db, B, sinceSeq, limit = 100) => pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, sinceSeq, limit,
  fetchImpl: async url => { const q = new URL(url).searchParams; return jsonFrom(db, Number(q.get('since_seq')), Number(q.get('limit'))); } });

test('N1: an empty replica syncs a purge with limit=1 (redacted receipt carries purge_proof, then the purge event)', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  await purgeSigned(A, 'demo');
  const page1 = await exportSignedDelta(A, REVIEWER, { collection: COL, limit: 1 });
  assert.equal(page1.entries.length, 1); assert.equal(page1.has_more, true);
  assert.equal(page1.entries[0].purged, true);
  assert.equal(page1.entries[0].receipt.actor, 'purged');
  assert.equal(page1.entries[0].purge_proof.purge.fact_id, 'demo');
  assert.equal((await applySignedDelta(B, REVIEWER, page1)).applied, 1);
  const page2 = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 1, limit: 1 });
  assert.equal(page2.entries[0].kind, 'purge');
  assert.equal((await applySignedDelta(B, REVIEWER, page2)).applied, 1);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
  assert.equal(tableCount(B, 'memory_versions'), 0);
  // a forged proof (different fact) never authenticates a redacted receipt
  const C = await createDb();
  const forged = structuredClone(page1); forged.entries[0].purge_proof.purge.fact_id = 'other';
  await assert.rejects(applySignedDelta(C, REVIEWER, forged), error('SYNC_UNAUTHENTICATED_PURGE'));
  const bare = structuredClone(page1); delete bare.entries[0].purge_proof;
  await assert.rejects(applySignedDelta(C, REVIEWER, bare), error('SYNC_UNAUTHENTICATED_PURGE'));
  assert.equal(tableCount(C, 'memory_receipts'), 0);
});

test('N3: a redacted receipt with a modified actor is refused', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  await purgeSigned(A, 'demo');
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.equal(bundle.entries[0].receipt.actor, 'purged');
  const evil = structuredClone(bundle); evil.entries[0].receipt.actor = 'evil';
  await assert.rejects(applySignedDelta(B, REVIEWER, evil), error('SYNC_TAMPERED'));
  assert.equal(tableCount(B, 'memory_receipts'), 0);
  await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(B.raw.prepare("SELECT actor FROM memory_receipts WHERE request_id='r1'").get().actor, 'purged');
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
});

test('M04: an empty page must confirm the requested cursor and never claim more pages', async () => {
  const B = await createDb();
  const bogus = { format: SYNC_BUNDLE_FORMAT, owner_id: OWNER, collection: COL, since_seq: 0, last_seq: 99, tip_hash: '0'.repeat(64), has_more: false, keys: [], entries: [] };
  await assert.rejects(pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, sinceSeq: 0,
    fetchImpl: async () => new Response(JSON.stringify(bogus)) }), error('SYNC_TAMPERED'));
  const valid = { ...bogus, last_seq: 0 };
  const r = await pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, sinceSeq: 0,
    fetchImpl: async () => new Response(JSON.stringify(valid)) });
  assert.equal(r.last_seq, 0);
  await assert.rejects(pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, sinceSeq: 0,
    fetchImpl: async () => new Response(JSON.stringify({ ...bogus, since_seq: 5 })) }), error('SYNC_TAMPERED'));
  await assert.rejects(pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, sinceSeq: 0,
    fetchImpl: async () => new Response(JSON.stringify({ ...valid, has_more: true })) }), error('SYNC_TAMPERED'));
  // A bundle that claims a final cursor different from its last entry is refused before writing.
  const A = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  await assert.rejects(applySignedDelta(B, REVIEWER, { ...bundle, last_seq: 99 }), error('SYNC_TAMPERED'));
});

test('M03/M04: push trims oversized pages to the body limit and reports the receiver-confirmed cursor', async () => {
  const synthetic = {
    format: SYNC_BUNDLE_FORMAT, owner_id: OWNER, collection: COL, since_seq: 0, last_seq: 100, tip_hash: 'f'.repeat(64), has_more: false, keys: [],
    entries: Array.from({ length: 100 }, (_, i) => ({
      kind: 'receipt', seq: i + 1, prev_hash: '0'.repeat(64), chain_hash: String(i + 1).padStart(64, '0'),
      receipt: { fact_id: `fact-${i}`, request_id: `req-${i}`, version: 1, actor: 'a' },
      version_row: { payload_json: JSON.stringify({ content: 'x'.repeat(8000) }) }, attestation: { seq: i + 1, chain_hash: String(i + 1).padStart(64, '0') }
    }))
  };
  assert.ok(new TextEncoder().encode(JSON.stringify(synthetic)).byteLength > MAX_SYNC_BODY_BYTES);
  const fitted = fitSyncBundleToBodyLimit(synthetic);
  assert.ok(new TextEncoder().encode(JSON.stringify(fitted)).byteLength <= MAX_SYNC_BODY_BYTES);
  assert.ok(fitted.entries.length > 0 && fitted.entries.length < 100);
  assert.equal(fitted.has_more, true);
  assert.equal(fitted.last_seq, fitted.entries[fitted.entries.length - 1].seq);
  assert.equal(fitted.tip_hash, fitted.entries[fitted.entries.length - 1].chain_hash);
  assert.equal(fitted.entries[0].seq, 1);
  assert.throws(() => fitSyncBundleToBodyLimit({ ...synthetic, entries: [{ ...synthetic.entries[0], payload: 'y'.repeat(MAX_SYNC_BODY_BYTES) }] }), error('SYNC_REMOTE_ERROR'));

  const A = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  let sentBody = null;
  const remoteResult = { ok: true, applied: 1, skipped: 0, conflicts: 1, conflict_proposals: [{ proposal_id: 'proposal-1', request_id: 'sync-conflict-1',
    fact_id: 'fact-a', operation: 'put', expected_version: 1, source_request_id: 'r1', extra: 'must not pass through' }],
    last_seq: 1, halted_at_seq: 2, injected: 'must not pass through' };
  const pushed = await pushSignedDelta(A, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER,
    fetchImpl: async (_url, init) => { sentBody = init.body; return new Response(JSON.stringify(remoteResult)); } });
  assert.equal(JSON.parse(sentBody).entries.length, 2);
  assert.equal(pushed.sent_last_seq, JSON.parse(sentBody).last_seq);
  assert.equal(pushed.sent_last_seq, 2);
  assert.equal(pushed.last_seq, 1); // confirmed by receiver, not the attempted end
  assert.equal(pushed.has_more, false);
  assert.equal(pushed.remote.last_seq, 1);
  assert.equal(pushed.remote.halted_at_seq, 2);
  assert.equal(Object.hasOwn(pushed.remote, 'injected'), false);
  assert.equal(Object.hasOwn(pushed.remote.conflict_proposals[0], 'extra'), false);
  for (const bad of [{ ...remoteResult, applied: '2' }, { ...remoteResult, last_seq: -1 }, { ok: false }, { ...remoteResult, conflicts: 1.5 },
    { ok: true, applied: 2, skipped: 0, conflicts: 0, conflict_proposals: [], last_seq: 3 },
    { ok: true, applied: 1, skipped: 0, conflicts: 0, conflict_proposals: [], last_seq: 1 },
    { ...remoteResult, halted_at_seq: 1 }, { ...remoteResult, halted_at_seq: 3 }]) {
    await assert.rejects(pushSignedDelta(A, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER,
      fetchImpl: async () => new Response(JSON.stringify(bad)) }), error('SYNC_REMOTE_ERROR'));
  }
});

test('M02: retry after a failed page resumes cleanly and verifies receipt/attestation gaps or mismatches', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  const originalBatch = B.batch.bind(B);
  let calls = 0;
  B.batch = async statements => { calls++; if (calls === 2) throw new Error('injected failure'); return originalBatch(statements); };
  await assert.rejects(applySignedDelta(B, REVIEWER, bundle), error('SYNC_APPLY_FAILED'));
  assert.deepEqual(state(B), { facts: 1, versions: 1, receipts: 1, attestations: 1, proposals: 1 });
  B.batch = originalBatch;
  const resumed = await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(resumed.applied, 1);
  assert.equal(resumed.skipped, 1);
  assert.equal(resumed.last_seq, 2);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');

  // A local attestation that disagrees with the signed receipt is refused before any write.
  const C = await createDb();
  await applySignedDelta(C, REVIEWER, bundle);
  C.raw.prepare("UPDATE memory_receipt_attestations SET signature_b64=? WHERE request_id='r1'").run('A'.repeat(86));
  const before = state(C);
  await assert.rejects(applySignedDelta(C, REVIEWER, bundle), error('SYNC_CONFLICT'));
  assert.deepEqual(state(C), before);

  // A missing receipt attestation (recovery gap) is reinstalled after consistency checks.
  const D = await createDb();
  await applySignedDelta(D, REVIEWER, bundle);
  D.raw.prepare("DELETE FROM memory_receipt_attestations WHERE request_id='r1'").run();
  const gap = await applySignedDelta(D, REVIEWER, bundle);
  assert.equal(gap.applied, 0);
  assert.equal(gap.skipped, 2);
  assert.equal((await verifyCollectionChain(D, OWNER, COL)).status, 'verified');
  assert.equal(tableCount(D, 'memory_receipt_attestations'), 2);
});

test('M01: explicit fork reconciliation restores a verified source chain, proposes local facts and syncs the successor cleanly', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r-a', 'fact-a', 'Fictional alpha from source.'));
  await writeSigned(B, put('r-b', 'fact-b', 'Fictional beta local only.'));
  const conflict = await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }));
  assert.equal(conflict.conflicts, 1);
  assert.equal(conflict.halted_at_seq, 1);

  const recoveryReviewer = { ...REVIEWER, scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export', 'memory:restore'] };
  const sourceArchive = await exportVerifiableCollection(A, recoveryReviewer, { collection: COL });
  const localExport = await exportCollection(B, recoveryReviewer, { collection: COL });
  const C = await new LocalDb(':memory:').init();
  open.push(C);
  const restored = await restoreVerifiableCollection(C, recoveryReviewer, sourceArchive);
  assert.equal(restored.status, 'verifiable_restored');
  assert.equal((await verifyCollectionChain(C, OWNER, COL)).status, 'verified');
  const plan = await proposeReconcileFromSource(C, WRITER, { source: sourceArchive, local: localExport, collection: COL });
  assert.equal(plan.required_successor_seq, 2);
  assert.equal(plan.proposals.length, 1);
  assert.deepEqual([plan.proposals[0].fact_id, plan.proposals[0].change, plan.proposals[0].expected_version], ['fact-b', 'add', 0]);
  const proposal = plan.proposals[0];
  await approveProposal(C, REVIEWER, { collection: COL, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
  await commitProposal(C, WRITER, { collection: COL, proposal_id: proposal.proposal_id }, 'put');
  const cReceipt = C.raw.prepare("SELECT request_id FROM memory_receipts WHERE fact_id='fact-b'").get();
  await attachReceiptAttestation(C, { owner_id: OWNER, collection_id: COL, request_id: cReceipt.request_id, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
  const delta = await exportSignedDelta(C, REVIEWER, { collection: COL, since_seq: 1 });
  assert.equal(delta.entries.length, 1);
  assert.equal(delta.entries[0].seq, 2);
  assert.equal(delta.entries[0].attestation.prev_hash, sourceArchive.receipt_attestations[0].chain_hash);
  const applied = await applySignedDelta(A, REVIEWER, delta);
  assert.equal(applied.applied, 1);
  assert.equal(applied.conflicts, 0);
  assert.equal((await verifyCollectionChain(A, OWNER, COL)).status, 'verified');
  assert.equal((await getFact(A, WRITER, { collection: COL, id: 'fact-a' })).content, 'Fictional alpha from source.');
  assert.equal((await getFact(A, WRITER, { collection: COL, id: 'fact-b' })).content, 'Fictional beta local only.');
});

test('M05: a sync:conflict proposal keeps links and witnesses', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('seed-1', 'fact-a', 'Fictional shared base.'));
  await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL }));
  const extra = { links: [{ type: 'depends_on', target_id: 'fact-b' }], witnesses: [{ kind: 'file_exists', path: 'docs/fictional.md' }] };
  const remote = { ...put('a-update', 'fact-a', 'Fictional remote v2.', 1), ...extra };
  await writeSigned(A, remote);
  await writeSigned(B, put('b-update', 'fact-a', 'Fictional local v2.', 1));
  const result = await applySignedDelta(B, REVIEWER, await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 1 }));
  assert.equal(result.conflicts, 1);
  const payload = JSON.parse(B.raw.prepare("SELECT payload_json FROM memory_proposals WHERE creator='sync:conflict'").get().payload_json);
  assert.deepEqual(payload.links, [{ target_id: 'fact-b', type: 'depends_on' }]);
  assert.deepEqual(payload.witnesses, [{ kind: 'file_exists', path: 'docs/fictional.md' }]);
});

test('L4: pulling a purge removes local usage counters and local vectors', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  assert.equal((await pullFrom(A, B, 0)).applied, 1);
  B.raw.prepare("INSERT INTO memory_local_usage(owner_id,collection_id,fact_id,read_count,search_hit_count,last_accessed_ms) VALUES(?,?,?,?,?,?)").run(OWNER, COL, 'demo', 1, 1, 1);
  B.raw.prepare("INSERT INTO local_memory_vectors(id,namespace,owner_id,collection_id,fact_id,version,chunk,embedding_version,dimensions,values_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('v-1', 'ns', OWNER, COL, 'demo', 1, 0, 'e1', 2, '[0.1,0.2]');
  await purgeSigned(A, 'demo');
  const r = await pullFrom(A, B, 1);
  assert.equal(r.applied, 1);
  assert.equal(tableCount(B, 'memory_local_usage'), 0);
  assert.equal(tableCount(B, 'local_memory_vectors'), 0);
});

test('N3: swapping fact_id + purge_proof between two redacted receipts is refused with no writes', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r-nova', 'nova', 'Fictional Nova.'));
  await writeSigned(A, put('r-venus', 'venus', 'Fictional Venus.'));
  await purgeSigned(A, 'nova');
  await purgeSigned(A, 'venus');
  const page1 = await exportSignedDelta(A, REVIEWER, { collection: COL, limit: 1 });
  const page2 = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: 1, limit: 1 });
  assert.equal(page1.entries[0].receipt.fact_id, 'nova'); assert.equal(page2.entries[0].receipt.fact_id, 'venus');
  const swapped = structuredClone(page1);
  swapped.entries[0].receipt.fact_id = 'venus';
  swapped.entries[0].purge_proof = structuredClone(page2.entries[0].purge_proof);
  const empty = state(B);
  await assert.rejects(applySignedDelta(B, REVIEWER, swapped), error('SYNC_TAMPERED'));
  assert.deepEqual(state(B), empty);
  assert.equal(tableCount(B, 'memory_purge_attestations'), 0);
  // the genuine pages still apply
  assert.equal((await applySignedDelta(B, REVIEWER, page1)).applied, 1);
});

test('N3: altering committed_at_ms, proposal_id or approval_id of a redacted receipt is refused with no writes', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  await purgeSigned(A, 'demo');
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.equal(bundle.entries[0].purged, true);
  const empty = state(B);
  for (const [field, value] of [['committed_at_ms', bundle.entries[0].receipt.committed_at_ms + 1], ['proposal_id', 'forged-proposal'], ['approval_id', 'forged-approval'], ['operation', 'delete'], ['version', 2]]) {
    const evil = structuredClone(bundle); evil.entries[0].receipt[field] = value;
    await assert.rejects(applySignedDelta(B, REVIEWER, evil), error('SYNC_TAMPERED'), field);
    assert.deepEqual(state(B), empty, field);
  }
  assert.equal((await applySignedDelta(B, REVIEWER, bundle)).applied, 2);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');
});

test('L4: a conflict at seq 1 never clears vectors or usage of a fact whose purge sits at seq 3', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('a1', 'fact-a', 'Fictional remote alpha.'));
  await writeSigned(A, put('a2', 'fact-b', 'Fictional beta note.'));
  await purgeSigned(A, 'fact-b');
  // B diverges on fact-a at seq 1 and holds fact-b unsigned, so seq 2 stays free locally
  await writeSigned(B, put('b1', 'fact-a', 'Fictional local alpha.'));
  const p = await proposeFact(B, WRITER, put('b2', 'fact-b', 'Fictional beta note.'));
  await approveProposal(B, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(B, WRITER, { collection: COL, proposal_id: p.proposal_id }, 'put');
  B.raw.prepare("INSERT INTO memory_local_usage(owner_id,collection_id,fact_id,read_count,search_hit_count,last_accessed_ms) VALUES(?,?,?,?,?,?)").run(OWNER, COL, 'fact-b', 2, 3, 1);
  B.raw.prepare("INSERT INTO local_memory_vectors(id,namespace,owner_id,collection_id,fact_id,version,chunk,embedding_version,dimensions,values_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('v-b', 'ns', OWNER, COL, 'fact-b', 1, 0, 'e1', 2, '[0.1,0.2]');
  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.deepEqual(bundle.entries.map(e => [e.kind, e.seq]), [['receipt', 1], ['receipt', 2], ['purge', 3]]);
  const r = await pullFrom(A, B, 0);
  assert.equal(r.halted_at_seq, 1); assert.equal(r.last_seq, 0); assert.equal(r.conflicts, 1);
  assert.equal(B.raw.prepare("SELECT deleted FROM memory_facts WHERE id='fact-b'").get().deleted, 0);
  assert.equal(tableCount(B, 'memory_purges'), 0);
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM local_memory_vectors WHERE fact_id='fact-b'").get().n, 1);
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_usage WHERE fact_id='fact-b'").get().n, 1);
});

test('L4: pulling a purge removes local proposal outcomes for the purged fact, and a conflict halt keeps them', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'demo', 'Fictional Aurora.'));
  assert.equal((await pullFrom(A, B, 0)).applied, 1);
  B.raw.prepare(`INSERT INTO memory_local_proposal_outcomes(owner_id,collection_id,proposal_id,fact_id,operation,outcome,saved_version,text_key,reason,decided_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(OWNER, COL, 'prop-demo', 'demo', 'put', 'rejected', null, null, 'nope', 1000);
  B.raw.prepare(`INSERT INTO memory_local_proposal_outcomes(owner_id,collection_id,proposal_id,fact_id,operation,outcome,saved_version,text_key,reason,decided_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(OWNER, COL, 'prop-other', 'other', 'put', 'rejected', null, null, 'keep', 1000);
  await purgeSigned(A, 'demo');
  const r = await pullFrom(A, B, 1);
  assert.equal(r.applied, 1);
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes WHERE fact_id='demo'").get().n, 0);
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes WHERE fact_id='other'").get().n, 1);

  // Conflict halt leaves outcomes untouched for a purge past the halted seq.
  const C = await createDb(), D = await createDb();
  await writeSigned(C, put('c1', 'fact-a', 'Fictional remote alpha.'));
  await writeSigned(C, put('c2', 'fact-b', 'Fictional beta note.'));
  await purgeSigned(C, 'fact-b');
  await writeSigned(D, put('d1', 'fact-a', 'Fictional local alpha.'));
  D.raw.prepare(`INSERT INTO memory_local_proposal_outcomes(owner_id,collection_id,proposal_id,fact_id,operation,outcome,saved_version,text_key,reason,decided_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(OWNER, COL, 'prop-fb', 'fact-b', 'put', 'rejected', null, null, 'keep-on-halt', 1000);
  const halted = await pullFrom(C, D, 0);
  assert.equal(halted.halted_at_seq, 1);
  assert.equal(D.raw.prepare("SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes WHERE fact_id='fact-b'").get().n, 1);
});

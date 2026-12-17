/** Signed receipt delta sync: A -> B, tamper refusal, conflict proposals, purge tombstones. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalDb } from '../../local/db.mjs';
import {
  proposeFact, approveProposal, commitProposal, getFact, MemoryError,
} from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import {
  generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, verifyCollectionChain,
} from '../../src/memory/attestation.mjs';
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

test('purged facts travel as signed tombstones with no payload text and stay verified on the receiver', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('secret-1', 'fact-secret', 'Fictional purged secret.'));
  await purgeFact(A, REVIEWER, { collection: COL, fact_id: 'fact-secret' });

  const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL });
  assert.equal(bundle.entries.length, 1);
  const entry = bundle.entries[0];
  assert.equal(entry.purged, true);
  assert.equal(entry.version_row, null);
  assert.equal(entry.receipt.digest, 'purged');
  assert.ok(!JSON.stringify(bundle).includes('Fictional purged secret'));

  const result = await applySignedDelta(B, REVIEWER, bundle);
  assert.equal(result.applied, 1);
  const chain = await verifyCollectionChain(B, OWNER, COL);
  assert.equal(chain.ok, true);
  assert.equal(chain.status, 'verified');
  assert.equal(chain.purged_count, 1);
  assert.equal(chain.links[0].status, 'purged_tombstone');
  await assert.rejects(getFact(B, WRITER, { collection: COL, id: 'fact-secret' }), error('NOT_FOUND'));
  assert.equal(B.raw.prepare("SELECT COUNT(*) AS n FROM memory_versions WHERE fact_id='fact-secret'").get().n, 0);
  assert.equal(B.raw.prepare("SELECT deleted FROM memory_facts WHERE id='fact-secret'").get().deleted, 1);
  assert.ok(B.raw.prepare("SELECT 1 FROM memory_purges WHERE fact_id='fact-secret'").get());
  assert.ok(!JSON.stringify(B.raw.prepare('SELECT payload_json FROM memory_versions').all()).includes('Fictional purged secret'));
});

test('signed delta module is Worker-safe: no Node built-in imports', () => {
  const src = readFileSync(new URL('../../src/memory/sync.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /node:|Buffer|require\(/);
});

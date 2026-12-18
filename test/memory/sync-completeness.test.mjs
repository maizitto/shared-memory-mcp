/** M04: completeness against an independently trusted checkpoint (pages, empty, mismatch, owner/collection binding). Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalDb } from '../../local/db.mjs';
import { proposeFact, approveProposal, commitProposal, MemoryError } from '../../src/memory/ledger.mjs';
import {
  generateOwnerKeyPair, registerOwnerKey, attachReceiptAttestation, verifyCollectionChain, GENESIS_HASH
} from '../../src/memory/attestation.mjs';
import { SYNC_BUNDLE_FORMAT, exportSignedDelta } from '../../src/memory/sync.mjs';
import { pullSignedDelta, pullVerifiedToAnchor, normalizeAnchor, SYNC_CHECKPOINT_FORMAT } from '../../local/sync.mjs';

const OWNER = 'owner-demo', COL = 'shared';
const WRITER = { owner_id: OWNER, subject: 'client-write', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const REVIEWER = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:read', 'memory:approve', 'memory:purge'] };
const error = code => e => e instanceof MemoryError && e.code === code;

let kp, signedAt, open;
beforeEach(async () => {
  kp = await generateOwnerKeyPair();
  signedAt = 1000;
  open = [];
});
afterEach(() => { for (const db of open) db.close(); });

async function createDb() {
  const db = await new LocalDb(':memory:').init();
  await registerOwnerKey(db, REVIEWER, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional checkpoint key' }, 500);
  open.push(db);
  return db;
}
const put = (request_id, fact_id, content) => ({ collection: COL, request_id, fact_id, operation: 'put', expected_version: 0, content,
  source: 'fictional-sync-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
async function writeSigned(db, command) {
  const p = await proposeFact(db, WRITER, command);
  await approveProposal(db, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, WRITER, { collection: COL, proposal_id: p.proposal_id }, 'put');
  await attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: command.request_id, key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: ++signedAt });
}
async function writeUnsigned(db, command) {
  const p = await proposeFact(db, WRITER, command);
  await approveProposal(db, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, WRITER, { collection: COL, proposal_id: p.proposal_id }, 'put');
}
const fetchFrom = (db, mutate = null) => async url => {
  const q = new URL(url).searchParams;
  const bundle = await exportSignedDelta(db, REVIEWER, { collection: q.get('collection'), since_seq: Number(q.get('since_seq')), limit: Number(q.get('limit')) });
  if (mutate) mutate(bundle, Number(q.get('since_seq')));
  return new Response(JSON.stringify(bundle), { headers: { 'content-type': 'application/json' } });
};

test('M04: pullVerifiedToAnchor verifies truncated pages to an independent checkpoint and ignores peer has_more=false lies', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  await writeSigned(A, put('r3', 'fact-c', 'Fictional gamma.'));
  const tip = await verifyCollectionChain(A, OWNER, COL);
  assert.equal(tip.tip_seq, 3);
  const anchor = normalizeAnchor({ format: SYNC_CHECKPOINT_FORMAT, owner_id: OWNER, collection: COL, seq: tip.tip_seq, chain_hash: tip.tip_hash }, { owner: OWNER, collection: COL });
  const base = { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor, limit: 1 };
  const result = await pullVerifiedToAnchor(B, { ...base, fetchImpl: fetchFrom(A) });
  assert.equal(result.completeness.status, 'verified_to_anchor');
  assert.equal(result.completeness.trusted_independently, true);
  assert.equal(result.completeness.beyond_anchor, 'unknown');
  assert.equal(result.completeness.absence_of_unknown_events, 'unprovable');
  assert.equal(result.pages, 3);
  assert.equal(result.applied, 3);
  assert.equal(result.last_seq, 3);
  assert.equal((await verifyCollectionChain(B, OWNER, COL)).status, 'verified');

  // A lying has_more=false on page 1 must not stop verification before the trusted anchor.
  const C = await createDb();
  const lied = await pullVerifiedToAnchor(C, { ...base, fetchImpl: fetchFrom(A, (bundle, since) => { if (since === 0) bundle.has_more = false; }) });
  assert.equal(lied.completeness.status, 'verified_to_anchor');
  assert.equal(lied.pages, 3);
  assert.equal((await verifyCollectionChain(C, OWNER, COL)).status, 'verified');
});

test('M04: empty/non-progress page before the anchor is explicitly unverified, not a false success', async () => {
  const B = await createDb();
  const anchor = { owner_id: OWNER, collection: COL, seq: 3, chain_hash: 'a'.repeat(64) };
  const emptyFetch = async url => {
    const since = Number(new URL(url).searchParams.get('since_seq'));
    return new Response(JSON.stringify({ format: SYNC_BUNDLE_FORMAT, owner_id: OWNER, collection: COL, since_seq: since, last_seq: since,
      tip_hash: GENESIS_HASH, has_more: false, keys: [], entries: [] }), { headers: { 'content-type': 'application/json' } });
  };
  const result = await pullVerifiedToAnchor(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor, limit: 100, fetchImpl: emptyFetch });
  assert.equal(result.completeness.status, 'unverified');
  assert.equal(result.completeness.reason, 'ANCHOR_NOT_REACHED');
  assert.equal(result.completeness.absence_of_unknown_events, 'unprovable');
  assert.equal(result.applied, 0);
  // Without an anchor the same single-page pull only reports not_verified, never verified completeness.
  const plain = await pullSignedDelta(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, limit: 100, fetchImpl: emptyFetch });
  assert.equal(plain.completeness.status, 'not_verified');
  assert.equal(plain.completeness.reason, 'NO_TRUSTED_ANCHOR');
});

test('M04: peer overrun is trimmed to the requested prefix even when the peer ignores limit', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  await writeSigned(A, put('r2', 'fact-b', 'Fictional beta.'));
  await writeSigned(A, put('r3', 'fact-c', 'Fictional gamma.'));
  const all = await verifyCollectionChain(A, OWNER, COL);
  assert.equal(all.tip_seq, 3);
  // Obtain the exact seq=2 hash from the source chain.
  const receiptAtt2 = A.raw.prepare('SELECT chain_hash FROM memory_receipt_attestations WHERE seq=2').get();
  const anchor = { owner_id: OWNER, collection: COL, seq: 2, chain_hash: receiptAtt2.chain_hash };
  const greedyFetch = async url => {
    const since = Number(new URL(url).searchParams.get('since_seq'));
    // Deliberately ignores both the requested limit and maxSeq: returns all remaining entries 1..3.
    const bundle = await exportSignedDelta(A, REVIEWER, { collection: COL, since_seq: since, limit: 200 });
    return new Response(JSON.stringify(bundle), { headers: { 'content-type': 'application/json' } });
  };
  const result = await pullVerifiedToAnchor(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor, limit: 100, fetchImpl: greedyFetch });
  assert.equal(result.completeness.status, 'verified_to_anchor');
  assert.equal(result.pages, 1);
  assert.equal(result.applied, 2);
  assert.equal(result.last_seq, 2);
  const chainB = await verifyCollectionChain(B, OWNER, COL);
  assert.equal(chainB.tip_seq, 2);
  assert.equal(chainB.tip_hash, receiptAtt2.chain_hash);
  // Entry 3 was not applied despite being present in the peer response.
  assert.deepEqual((await B.prepare('SELECT id FROM memory_facts ORDER BY id').all()).results.map(r => r.id), ['fact-a', 'fact-b']);
});

test('M04: halt or non-verified local chain at seq>0 never returns verified_to_anchor even if local hash matches anchor', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(B, put('b1', 'fact-other', 'Fictional other local.'));
  const localTip = await verifyCollectionChain(B, OWNER, COL);
  const anchorLocal = { owner_id: OWNER, collection: COL, seq: localTip.tip_seq, chain_hash: localTip.tip_hash };
  // Peer A has a conflicting seq=1. Even though B's local hash matches the trusted anchor, the pull halts -> unverified.
  await writeSigned(A, put('a1', 'fact-a', 'Fictional alpha remote.'));
  const halted = await pullVerifiedToAnchor(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor: anchorLocal, limit: 100, fetchImpl: fetchFrom(A) });
  assert.equal(halted.completeness.status, 'unverified');
  assert.equal(halted.completeness.reason, 'SYNC_HALTED');

  // A partial/unsigned local chain (signed seq=1 + unsigned receipt) is not verified_to_anchor for seq>0.
  const C = await createDb();
  await writeSigned(C, put('c1', 'fact-signed', 'Fictional signed fact.'));
  await writeUnsigned(C, put('c2', 'fact-unsigned', 'Fictional unsigned fact.'));
  const cChain = await verifyCollectionChain(C, OWNER, COL);
  assert.equal(cChain.status, 'partial');
  const anchorC = { owner_id: OWNER, collection: COL, seq: 1, chain_hash: C.raw.prepare('SELECT chain_hash FROM memory_receipt_attestations WHERE seq=1').get().chain_hash };
  const incomplete = await pullVerifiedToAnchor(C, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor: anchorC, sinceSeq: 1, limit: 100, fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.equal(incomplete.completeness.status, 'unverified');
  assert.equal(incomplete.completeness.reason, 'LOCAL_CHAIN_UNVERIFIED');
  assert.equal(incomplete.pages, 0);
});

test('M04: anchor mismatch, owner/collection binding and local chain tamper are rejected/unverified', async () => {
  const A = await createDb(), B = await createDb();
  await writeSigned(A, put('r1', 'fact-a', 'Fictional alpha.'));
  const tip = await verifyCollectionChain(A, OWNER, COL);
  const wrongHash = { owner_id: OWNER, collection: COL, seq: tip.tip_seq, chain_hash: 'f'.repeat(64) };
  const result = await pullVerifiedToAnchor(B, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor: wrongHash, limit: 10, fetchImpl: fetchFrom(A) });
  assert.equal(result.completeness.status, 'unverified');
  assert.equal(result.completeness.reason, 'ANCHOR_MISMATCH');
  assert.throws(() => normalizeAnchor({ owner_id: OWNER, collection: COL, seq: 1, chain_hash: 'a'.repeat(64) }, { owner: 'other', collection: COL }), error('INVALID_ANCHOR'));
  assert.throws(() => normalizeAnchor({ owner_id: OWNER, collection: 'other', seq: 1, chain_hash: 'a'.repeat(64) }, { owner: OWNER, collection: COL }), error('INVALID_ANCHOR'));
  assert.throws(() => normalizeAnchor({ owner_id: OWNER, collection: COL, seq: 0, chain_hash: 'a'.repeat(64) }), error('INVALID_ANCHOR'));
  assert.throws(() => normalizeAnchor({ owner_id: OWNER, collection: COL, seq: 1, chain_hash: 'bad' }), error('INVALID_ANCHOR'));
  const genesisAnchor = { owner_id: OWNER, collection: COL, seq: 0, chain_hash: GENESIS_HASH };
  const empty = await createDb();
  const zero = await pullVerifiedToAnchor(empty, { remoteUrl: 'https://sync.example', token: 'tok', collection: COL, principal: REVIEWER, ownerId: OWNER, anchor: genesisAnchor, limit: 10, fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.equal(zero.completeness.status, 'verified_to_anchor');
  assert.equal(zero.pages, 0);
});

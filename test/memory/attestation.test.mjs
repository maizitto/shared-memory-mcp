/** ES256 receipt attestation: hash chain, tamper detection, purge tombstones, key revocation. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalD1, writer } from './testkit.mjs';
import { proposeFact, approveProposal, commitProposal, MemoryError } from '../../src/memory/ledger.mjs';
import { RETENTION_SCHEMA, purgeFact } from '../../src/memory/retention.mjs';
import {
  attachPurgeAttestation, canonicalSignaturePayload, receiptEnvelope, purgeEnvelope, canonicalPurgeInput, computePurgeChainHash, signEnvelope, verifyEnvelope,
  ATTESTATION_ALG, GENESIS_HASH, ATTESTATION_MODES, generateOwnerKeyPair, importPublicKey, importPrivateKey, canonicalReceiptInput, computeChainHash,
  signChainHash, verifyChainHashSignature, registerOwnerKey, listOwnerKeys, revokeOwnerKey, attachReceiptAttestation, verifyCollectionChain, verifyFactAttestation,
} from '../../src/memory/attestation.mjs';

const OWNER = 'owner-demo', COL = 'shared', a = writer();
const owner = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:approve', 'memory:purge'] };
const error = code => e => e instanceof MemoryError && e.code === code;
let db, kp;

const put = (request_id, fact_id, content, expected_version = 0) => ({ collection: COL, request_id, fact_id, operation: 'put', expected_version, content,
  source: 'fictional-attestation-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z' });
const del = (request_id, fact_id, expected_version) => ({ collection: COL, request_id, fact_id, operation: 'delete', expected_version });
async function write(command) {
  const p = await proposeFact(db, a, command);
  await approveProposal(db, owner, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, a, { collection: COL, proposal_id: p.proposal_id }, command.operation);
  return command.request_id;
}
const sign = (request_id, signed_at_ms = 1000, key = kp) => attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id, key_id: key.key_id, private_jwk: key.private_jwk, signed_at_ms });
const verify = () => verifyCollectionChain(db, OWNER, COL);
const codes = r => r.issues.map(i => i.code);
const one = (sql, ...args) => db.raw.prepare(sql).get(...args);
/** put a, put b, update a, delete b: four signed receipts. */
async function chain() {
  const ids = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.')),
    await write(put('r3', 'fact-a', 'Fictional alpha note, revised.', 1)), await write(del('r4', 'fact-b', 1))];
  for (const id of ids) await sign(id);
  return ids;
}

beforeEach(async () => {
  db = await new LocalD1().init();
  for (const sql of RETENTION_SCHEMA) await db.prepare(sql).run();
  kp = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'fictional laptop key' }, 500);
});
afterEach(() => db.close());

test('constants and ES256 key pairs: deterministic thumbprint id, strict JWK validation', async () => {
  assert.equal(ATTESTATION_ALG, 'ES256'); assert.equal(GENESIS_HASH, '0'.repeat(64)); assert.deepEqual(ATTESTATION_MODES, ['off', 'advisory', 'strict']);
  assert.match(kp.key_id, /^k-[0-9a-f]{24}$/);
  assert.equal(kp.alg, 'ES256'); assert.equal(kp.public_jwk.d, undefined); assert.ok(kp.private_jwk.d);
  await importPublicKey(kp.public_jwk); await importPrivateKey(kp.private_jwk);
  await assert.rejects(importPublicKey({ ...kp.public_jwk, kty: 'RSA' }), error('INVALID_KEY'));
  await assert.rejects(importPublicKey({ ...kp.public_jwk, crv: 'P-384' }), error('INVALID_KEY'));
  await assert.rejects(importPublicKey(kp.private_jwk), error('INVALID_KEY'));
  await assert.rejects(importPrivateKey(kp.public_jwk), error('INVALID_KEY'));
  await assert.rejects(importPublicKey({ ...kp.public_jwk, x: 'AAAA' }), error('INVALID_KEY'));
  const other = await generateOwnerKeyPair();
  assert.notEqual(other.key_id, kp.key_id);
});

test('canonical input is deterministic; chain hash and signature round-trip; tampering and wrong keys fail', async () => {
  const r = { owner_id: OWNER, collection_id: COL, request_id: 'r', digest: 'd', proposal_id: 'p', approval_id: 'ap', fact_id: 'f', operation: 'put', version: 1, actor: 'x', committed_at_ms: 5, extra: 'ignored' };
  const text = canonicalReceiptInput(r, GENESIS_HASH);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['owner_id', 'collection_id', 'request_id', 'digest', 'proposal_id', 'approval_id', 'fact_id', 'operation', 'version', 'actor', 'committed_at_ms', 'prev_hash']);
  assert.equal(text, canonicalReceiptInput({ ...r }, GENESIS_HASH));
  const h = await computeChainHash(r, GENESIS_HASH);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(h, await computeChainHash({ ...r, actor: 'y' }, GENESIS_HASH));
  assert.notEqual(h, await computeChainHash(r, h));
  const sig = await signChainHash(kp.private_jwk, h);
  assert.match(sig, /^[A-Za-z0-9_-]+$/);
  assert.equal(await verifyChainHashSignature(kp.public_jwk, h, sig), true);
  assert.equal(await verifyChainHashSignature(kp.public_jwk, 'f'.repeat(64), sig), false);
  assert.equal(await verifyChainHashSignature((await generateOwnerKeyPair()).public_jwk, h, sig), false);
  assert.equal(await verifyChainHashSignature(kp.public_jwk, h, 'not base64 !'), false);
  assert.equal(await verifyChainHashSignature(kp.public_jwk, h, sig.slice(0, -4)), false);
});

test('register, list and revoke keys require approve scope and a matching thumbprint', async () => {
  const list = await listOwnerKeys(db, OWNER);
  assert.equal(list.length, 1); assert.equal(list[0].key_id, kp.key_id); assert.equal(list[0].revoked_at_ms, null); assert.equal(list[0].alg, 'ES256');
  const k2 = await generateOwnerKeyPair();
  const writerOnly = { owner_id: OWNER, subject: 'client-a', collections: [COL], scopes: ['memory:read', 'memory:write'] };
  await assert.rejects(registerOwnerKey(db, writerOnly, { key_id: k2.key_id, public_jwk: k2.public_jwk, label: 'x' }), error('FORBIDDEN'));
  await assert.rejects(registerOwnerKey(db, owner, { key_id: kp.key_id, public_jwk: k2.public_jwk, label: 'x' }), error('INVALID_KEY_ID'));
  await assert.rejects(registerOwnerKey(db, owner, { key_id: k2.key_id, public_jwk: k2.private_jwk, label: 'x' }), error('INVALID_KEY'));
  await assert.rejects(registerOwnerKey(db, owner, { key_id: kp.key_id, public_jwk: kp.public_jwk, label: 'again' }), error('KEY_EXISTS'));
  await registerOwnerKey(db, { ...owner, scopes: undefined, grants: { shared: ['memory:approve'] } }, { key_id: k2.key_id, public_jwk: k2.public_jwk, label: 'second' }, 600);
  assert.equal((await listOwnerKeys(db, OWNER)).length, 2);
  await assert.rejects(revokeOwnerKey(db, writerOnly, { key_id: k2.key_id }), error('FORBIDDEN'));
  await assert.rejects(revokeOwnerKey(db, owner, { key_id: 'k-missing' }), error('NOT_FOUND'));
  assert.deepEqual(await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 700), {
    key_id: k2.key_id, revoked_at_ms: 700, already_revoked: false, revocation_mode: 'sequence',
    thresholds: [{ collection_id: 'shared', cutoff_seq: 0, cutoff_hash: GENESIS_HASH }]
  });
  const again = await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 800);
  assert.equal(again.revoked_at_ms, 700);
  assert.equal(again.already_revoked, true);
  assert.equal(again.revocation_mode, 'sequence');
  assert.equal((await listOwnerKeys(db, 'owner-other')).length, 0);
});

test('a chain of signed create/update/delete receipts verifies; each fact version verifies', async () => {
  assert.deepEqual({ ...(await verify()), links: undefined }, { ok: true, status: 'verified', verified_count: 0, unsigned_count: 0, purged_count: 0, verified_purge_count: 0, tip_seq: 0, tip_hash: GENESIS_HASH, links: undefined, issues: [] });
  const ids = await chain();
  const r = await verify();
  assert.equal(r.ok, true); assert.equal(r.status, 'verified'); assert.equal(r.verified_count, 4); assert.equal(r.unsigned_count, 0); assert.equal(r.tip_seq, 4); assert.deepEqual(r.issues, []);
  const rows = db.raw.prepare('SELECT * FROM memory_receipt_attestations ORDER BY seq').all();
  assert.deepEqual(rows.map(x => x.seq), [1, 2, 3, 4]); assert.equal(rows[0].prev_hash, GENESIS_HASH);
  for (let i = 1; i < 4; i++) assert.equal(rows[i].prev_hash, rows[i - 1].chain_hash);
  assert.equal(r.tip_hash, rows[3].chain_hash);
  for (const [fact, version] of [['fact-a', 1], ['fact-a', 2], ['fact-b', 1], ['fact-b', 2]]) {
    const v = await verifyFactAttestation(db, OWNER, COL, fact, version, { requireLatestHead: false });
    assert.equal(v.status, 'verified', `${fact}@${version}`); assert.equal(v.key_id, kp.key_id); assert.match(v.chain_hash, /^[0-9a-f]{64}$/);
  }
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 9)).status, 'unsigned');
  await assert.rejects(sign(ids[0]), error('ALREADY_ATTESTED'));
  // a custom signer works too
  const id = await write(put('r5', 'fact-c', 'Fictional gamma note.'));
  const att = await attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: id, key_id: kp.key_id, signer: h => signChainHash(kp.private_jwk, h), signed_at_ms: 1100 });
  assert.equal(att.seq, 5); assert.equal((await verify()).status, 'verified');
});

test('attach refuses wrong signers, unknown receipts and unknown keys; unsigned receipts make the chain partial', async () => {
  const [r1, r2] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.'))];
  assert.equal((await verify()).status, 'unsigned');
  const wrong = await generateOwnerKeyPair();
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: r1, key_id: kp.key_id, private_jwk: wrong.private_jwk }), error('SIGNATURE_INVALID'));
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: 'nope', key_id: kp.key_id, private_jwk: kp.private_jwk }), error('NOT_FOUND'));
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: r1, key_id: 'k-unknown', private_jwk: kp.private_jwk }), error('KEY_UNKNOWN'));
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: r1, key_id: kp.key_id }), error('INVALID_ARGUMENTS'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM memory_receipt_attestations').get().n, 0);
  await sign(r1);
  const r = await verify();
  assert.equal(r.status, 'partial'); assert.equal(r.ok, false); assert.equal(r.verified_count, 1); assert.equal(r.unsigned_count, 1);
  assert.deepEqual(codes(r), ['UNSIGNED_RECEIPT']);
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-b', 1)).status, 'unsigned');
  await sign(r2);
  assert.equal((await verify()).status, 'verified');
});

test('direct SQL tamper of memory_versions.payload_json is detected', async () => {
  await chain();
  const row = one("SELECT payload_json FROM memory_versions WHERE fact_id='fact-a' AND version=2");
  db.raw.prepare("UPDATE memory_versions SET payload_json=? WHERE fact_id='fact-a' AND version=2").run(row.payload_json.replace('revised', 'forged'));
  const r = await verify();
  assert.equal(r.status, 'tampered'); assert.equal(r.ok, false); assert.ok(codes(r).includes('PAYLOAD_DIGEST_MISMATCH'));
  const v = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 2);
  assert.equal(v.status, 'tampered'); assert.equal(v.reason, 'PAYLOAD_DIGEST_MISMATCH');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { requireLatestHead: false })).status, 'verified');
});

test('direct SQL tamper of memory_receipts is detected', async () => {
  await chain();
  db.raw.prepare("UPDATE memory_receipts SET committed_at_ms=committed_at_ms+1 WHERE request_id='r2'").run();
  let r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('CHAIN_HASH_MISMATCH'));
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-b', 1)).reason, 'CHAIN_HASH_MISMATCH');
  db.raw.prepare("UPDATE memory_receipts SET committed_at_ms=committed_at_ms-1 WHERE request_id='r2'").run();
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_receipts SET actor='someone-else' WHERE request_id='r3'").run();
  r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('CHAIN_HASH_MISMATCH'));
  // an attacker who also recomputes chain_hash still cannot forge the signature
  const att = one("SELECT * FROM memory_receipt_attestations WHERE request_id='r3'"), rec = one("SELECT * FROM memory_receipts WHERE request_id='r3'");
  db.raw.prepare("UPDATE memory_receipt_attestations SET chain_hash=? WHERE request_id='r3'").run(await computeChainHash(rec, att.prev_hash));
  r = await verify();
  assert.ok(codes(r).includes('SIGNATURE_INVALID'));
});

test('removing an intermediate attestation breaks the chain', async () => {
  await chain();
  db.raw.prepare("DELETE FROM memory_receipt_attestations WHERE seq=2").run();
  const r = await verify();
  assert.equal(r.status, 'tampered');
  assert.ok(codes(r).includes('CHAIN_GAP')); assert.ok(codes(r).includes('CHAIN_BROKEN')); assert.ok(codes(r).includes('UNSIGNED_RECEIPT'));
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 2)).status, 'tampered');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-b', 1)).status, 'unsigned');
});

test('rows written around the ledger (memory_facts, memory_versions) are detected', async () => {
  await chain();
  db.raw.prepare("INSERT INTO memory_facts(owner_id,collection_id,id,version,deleted,indexed_version,updated_at_ms) VALUES(?,?,?,?,0,0,1)").run(OWNER, COL, 'fact-injected', 1);
  let r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('UNATTESTED_HEAD'));
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-injected', 1)).reason, 'UNATTESTED_HEAD');
  db.raw.prepare("DELETE FROM memory_facts WHERE id='fact-injected'").run();
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_facts SET version=7 WHERE id='fact-a'").run();
  assert.ok(codes(await verify()).includes('UNATTESTED_HEAD'));
  db.raw.prepare("UPDATE memory_facts SET version=2 WHERE id='fact-a'").run();
  db.raw.prepare("UPDATE memory_facts SET deleted=0 WHERE id='fact-b'").run();
  assert.ok(codes(await verify()).includes('HEAD_STATE_MISMATCH'));
  db.raw.prepare("UPDATE memory_facts SET deleted=1 WHERE id='fact-b'").run();
  db.raw.prepare("INSERT INTO memory_versions(owner_id,collection_id,fact_id,version,operation,payload_json,actor,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?)").run(OWNER, COL, 'fact-a', 9, 'put', '{}', 'x', 1);
  assert.ok(codes(await verify()).includes('ORPHAN_VERSION'));
});

test('purging a signed fact keeps the chain intact as a tombstone; later facts stay verified', async () => {
  const [r1, r2, r3] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.')), await write(put('r3', 'fact-c', 'Fictional gamma note.'))];
  for (const id of [r1, r2, r3]) await sign(id);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-b' });
  assert.equal(one("SELECT digest FROM memory_receipts WHERE request_id='r2'").digest, 'purged');
  // an unsigned purge proves nothing about who authorised it: partial, never verified
  let r = await verify();
  assert.equal(r.status, 'partial'); assert.ok(codes(r).includes('UNSIGNED_PURGE'));
  const p = await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-b', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 1000 });
  assert.equal(p.seq, 4);
  r = await verify();
  assert.equal(r.status, 'verified'); assert.equal(r.ok, true); assert.equal(r.verified_count, 2); assert.equal(r.purged_count, 1); assert.equal(r.verified_purge_count, 1);
  assert.deepEqual(r.links.map(l => l.status), ['verified', 'purged_tombstone', 'verified', 'purge_event']);
  const v = await verifyFactAttestation(db, OWNER, COL, 'fact-b', 1);
  assert.equal(v.status, 'purged'); assert.equal(v.purged_tombstone, true); assert.equal(v.purge_attested, true);
  const r4 = await write(put('r4', 'fact-d', 'Fictional delta note.'));
  const s4 = await sign(r4);
  assert.equal(s4.seq, 5); assert.equal(s4.prev_hash, p.chain_hash); // receipt and purge events share one sequence
  r = await verify();
  assert.equal(r.status, 'verified'); assert.equal(r.verified_count, 3); assert.equal(r.purged_count, 1); assert.equal(r.tip_seq, 5);
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-d', 1)).status, 'verified');
  await assert.rejects(attachReceiptAttestation(db, { owner_id: OWNER, collection_id: COL, request_id: 'r2', key_id: kp.key_id, private_jwk: kp.private_jwk }), error('RECEIPT_PURGED'));
  // faking a tombstone does not hide tampering: a receipt marked purged without a purge record fails
  db.raw.prepare("UPDATE memory_receipts SET digest='purged' WHERE request_id='r1'").run();
  assert.ok(codes(await verify()).includes('CHAIN_HASH_MISMATCH'));
});

test('a signature made before revocation stays valid; signing after revocation is refused', async () => {
  const k2 = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: k2.key_id, public_jwk: k2.public_jwk, label: 'second key' }, 500);
  const [r1, r2, r3] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.')), await write(put('r3', 'fact-c', 'Fictional gamma note.'))];
  await sign(r1, 1000, k2);
  await revokeOwnerKey(db, owner, { key_id: k2.key_id }, 2000);
  assert.equal((await verify()).verified_count, 1);
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1)).status, 'verified');
  await assert.rejects(sign(r2, 3000, k2), error('KEY_REVOKED'));
  await sign(r2, 3000, kp);
  // a row forged straight into SQL with the revoked key and a post-revocation timestamp is rejected by the verifier
  const rec = one("SELECT * FROM memory_receipts WHERE request_id='r3'"), tip = one('SELECT * FROM memory_receipt_attestations ORDER BY seq DESC LIMIT 1');
  const chainHash = await computeChainHash(rec, tip.chain_hash);
  db.raw.prepare('INSERT INTO memory_receipt_attestations VALUES(?,?,?,?,?,?,?,?,?,?)').run(OWNER, COL, r3, 3, tip.chain_hash, chainHash, k2.key_id, 'ES256', await signChainHash(k2.private_jwk, chainHash), 3500);
  const r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('KEY_REVOKED'));
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-c', 1)).reason, 'KEY_REVOKED');
});

test('R9 legacy-time receipt remains historically verifiable but carries no current trust eligibility', async () => {
  const [requestId] = [await write(put('r9-legacy', 'fact-r9', 'Fictional R9 audit fixture.'))];
  await sign(requestId, 1000);
  // Model a pre-sequence legacy database row: no sequence revocation/cutoff exists.
  db.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=? WHERE owner_id=? AND key_id=?')
    .run(2000, OWNER, kp.key_id);
  const point = await verifyFactAttestation(db, OWNER, COL, 'fact-r9', 1, { includePayload: true });
  assert.equal(point.status, 'verified');
  assert.equal(point.current_key_trusted, false);
  assert.equal(point.key_trust_reason, 'LEGACY_TIME_REVOKED');
  assert.equal(point.verified_payload.content, 'Fictional R9 audit fixture.');
  const history = await verifyCollectionChain(db, OWNER, COL);
  assert.equal(history.status, 'verified', 'audit chain records historical authenticity, not current trust');
});

test('a link signed by an unregistered key id is KEY_UNKNOWN', async () => {
  const [r1] = [await write(put('r1', 'fact-a', 'Fictional alpha note.'))];
  await sign(r1);
  db.raw.exec('PRAGMA foreign_keys=OFF');
  db.raw.prepare("UPDATE memory_receipt_attestations SET key_id='k-000000000000000000000000'").run();
  const r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('KEY_UNKNOWN'));
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1)).reason, 'KEY_UNKNOWN');
});

test('the attestation module is Worker-safe: no Node built-in imports, no Buffer', () => {
  for (const file of ['attestation.mjs', 'attestation-schema.mjs']) {
    const src = readFileSync(new URL(`../../src/memory/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /node:|Buffer|require\(/);
  }
});

test('H6: the signature binds seq, key id, algorithm and signing time; kinds cannot be swapped', async () => {
  const [r1] = [await write(put('r1', 'fact-a', 'Fictional alpha note.'))];
  await sign(r1, 1000);
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_receipt_attestations SET signed_at_ms=1500 WHERE request_id='r1'").run();
  assert.ok(codes(await verify()).includes('SIGNATURE_INVALID'));
  const env = { v: 2, kind: 'receipt', chain_hash: 'a'.repeat(64), prev_hash: GENESIS_HASH, seq: 1, key_id: kp.key_id, alg: 'ES256', signed_at_ms: 10,
    owner_id: OWNER, collection_id: COL, request_id: 'r-env', proposal_id: 'p-env', approval_id: 'a-env', fact_id: 'fact-env', operation: 'put', version: 1, committed_at_ms: 5 };
  assert.equal(canonicalSignaturePayload(env), JSON.stringify(env));
  assert.deepEqual(Object.keys(JSON.parse(canonicalSignaturePayload(env))), ['v', 'kind', 'chain_hash', 'prev_hash', 'seq', 'key_id', 'alg', 'signed_at_ms',
    'owner_id', 'collection_id', 'request_id', 'proposal_id', 'approval_id', 'fact_id', 'operation', 'version', 'committed_at_ms']);
  const sig = await signEnvelope(kp.private_jwk, env);
  assert.equal(await verifyEnvelope(kp.public_jwk, env, sig), true);
  for (const bad of [{ seq: 2 }, { kind: 'purge' }, { signed_at_ms: 11 }, { key_id: 'k-other' }, { chain_hash: 'b'.repeat(64) }, { prev_hash: 'c'.repeat(64) },
    { owner_id: 'o2' }, { collection_id: 'c2' }, { request_id: 'r2' }, { proposal_id: 'p2' }, { approval_id: 'a2' }, { fact_id: 'f2' }, { operation: 'delete' }, { version: 2 }, { committed_at_ms: 6 }]) {
    assert.equal(await verifyEnvelope(kp.public_jwk, { ...env, ...bad }, sig), false, JSON.stringify(bad));
  }
  assert.throws(() => canonicalSignaturePayload({ ...env, v: 1 }), error('INVALID_ARGUMENTS'));
  for (const bad of [{ prev_hash: 'xyz' }, { owner_id: '' }, { fact_id: undefined }, { operation: 'purge' }, { version: 0 }, { version: 1.5 }, { committed_at_ms: -1 }, { approval_id: 7 }]) {
    assert.throws(() => canonicalSignaturePayload({ ...env, ...bad }), error('INVALID_ARGUMENTS'), JSON.stringify(bad));
  }
  // the purge envelope stays the compact 0.9.0 form
  const penv = { v: 2, kind: 'purge', chain_hash: 'a'.repeat(64), seq: 3, key_id: kp.key_id, alg: 'ES256', signed_at_ms: 10 };
  assert.equal(canonicalSignaturePayload(penv), JSON.stringify(penv));
  assert.deepEqual(purgeEnvelope({ ...penv, prev_hash: GENESIS_HASH, extra: 1 }), penv);
  const rowAtt = { chain_hash: env.chain_hash, prev_hash: env.prev_hash, seq: 1, key_id: kp.key_id, alg: 'ES256', signed_at_ms: 10 };
  assert.deepEqual(receiptEnvelope(rowAtt, { ...env, digest: 'x', actor: 'someone' }), env);
  await assert.rejects(sign(await write(put('r9', 'fact-z', 'Fictional zeta note.')), 100), error('KEY_NOT_YET_VALID'));
});

test('C1/H1: purge events are signed, bind their fields, and advance the unified sequence', async () => {
  const ids = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.'))];
  for (const id of ids) await sign(id);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  const p = await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, signer: async h => signChainHash(kp.private_jwk, h), signed_at_ms: 2000 });
  assert.equal(p.seq, 3);
  const row = one("SELECT * FROM memory_purges WHERE fact_id='fact-a'");
  assert.equal(p.chain_hash, await computePurgeChainHash(row, ids.length ? one('SELECT chain_hash FROM memory_receipt_attestations WHERE seq=2').chain_hash : ''));
  assert.match(canonicalPurgeInput(row, GENESIS_HASH), /^\{"kind":"purge","owner_id":"owner-demo","collection_id":"shared","fact_id":"fact-a","last_version":1,/);
  await assert.rejects(attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, private_jwk: kp.private_jwk }), error('ALREADY_ATTESTED'));
  await assert.rejects(attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-b', key_id: kp.key_id, private_jwk: kp.private_jwk }), error('NOT_FOUND'));
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_purges SET purged_by='someone-else' WHERE fact_id='fact-a'").run();
  assert.ok(codes(await verify()).includes('PURGE_HASH_MISMATCH'));
  db.raw.prepare("UPDATE memory_purges SET purged_by=? WHERE fact_id='fact-a'").run(row.purged_by);
  db.raw.prepare("UPDATE memory_facts SET deleted=0 WHERE id='fact-a'").run();
  assert.ok(codes(await verify()).includes('HEAD_STATE_MISMATCH'));
});

test('H5: head rollback, missing head and version metadata mismatch are detected', async () => {
  const [r1, r2, r3] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.')), await write(put('r3', 'fact-a', 'Fictional alpha note, revised.', 1))];
  for (const id of [r1, r2, r3]) await sign(id);
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_versions SET actor='forged' WHERE fact_id='fact-b'").run();
  assert.ok(codes(await verify()).includes('VERSION_METADATA_MISMATCH'));
  db.raw.prepare("UPDATE memory_versions SET actor=(SELECT actor FROM memory_receipts WHERE request_id='r2') WHERE fact_id='fact-b'").run();
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_versions SET recorded_at_ms=recorded_at_ms+5 WHERE fact_id='fact-b'").run();
  assert.ok(codes(await verify()).includes('VERSION_METADATA_MISMATCH'));
  db.raw.prepare("UPDATE memory_versions SET recorded_at_ms=recorded_at_ms-5 WHERE fact_id='fact-b'").run();
  db.raw.prepare("UPDATE memory_facts SET version=1 WHERE id='fact-a'").run();
  assert.ok(codes(await verify()).includes('HEAD_VERSION_ROLLBACK'));
  db.raw.prepare("UPDATE memory_facts SET version=2 WHERE id='fact-a'").run();
  db.raw.prepare("DELETE FROM memory_facts WHERE id='fact-b'").run();
  assert.ok(codes(await verify()).includes('MISSING_HEAD'));
});

test('N2: a receipt and a purge signed concurrently get distinct seq [2, 3] and a continuous chain', async () => {
  const [r1, r2] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.'))];
  await sign(r1);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  // A slow external signer widens the window: both read the same tip before either one inserts.
  const slow = async digest => { await new Promise(r => setTimeout(r, 15)); return signChainHash(kp.private_jwk, digest); };
  const base = { owner_id: OWNER, collection_id: COL, key_id: kp.key_id, signer: slow, signed_at_ms: 2000 };
  const [rec, pur] = await Promise.all([
    attachReceiptAttestation(db, { ...base, request_id: r2 }),
    attachPurgeAttestation(db, { ...base, fact_id: 'fact-a' }),
  ]);
  assert.deepEqual([rec.seq, pur.seq].sort(), [2, 3]);
  const v = await verify();
  assert.equal(v.status, 'verified'); assert.deepEqual(v.issues, []); assert.equal(v.tip_seq, 3);
  // the reservation table makes a duplicate seq impossible at the database level
  assert.throws(() => db.raw.prepare("INSERT INTO memory_chain_links(owner_id,collection_id,seq,kind,ref_id,prev_hash,chain_hash) VALUES(?,?,?,?,?,?,?)").run(OWNER, COL, 2, 'purge', 'x', GENESIS_HASH, GENESIS_HASH), /UNIQUE|PRIMARY/);
  assert.equal(one('SELECT COUNT(*) AS n FROM memory_chain_links').n, 3);
});

test('H5: verifyFactAttestation reports HEAD_VERSION_ROLLBACK when the head was rolled back behind the receipts', async () => {
  await chain();
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 2)).status, 'verified');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1)).reason, 'HEAD_VERSION_ROLLBACK');
  db.raw.exec('PRAGMA foreign_keys=OFF');
  db.raw.prepare("UPDATE memory_facts SET version=1 WHERE id='fact-a'").run();
  const v = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1);
  assert.equal(v.status, 'tampered'); assert.equal(v.reason, 'HEAD_VERSION_ROLLBACK');
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { requireLatestHead: false })).status, 'verified');
});

test('N3: the receipt signature binds fact_id, request/proposal/approval ids and commit time even after a purge', async () => {
  const [r1, r2] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.'))];
  await sign(r1); await sign(r2);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 2000 });
  assert.equal(one("SELECT digest FROM memory_receipts WHERE request_id='r1'").digest, 'purged');
  assert.equal((await verify()).status, 'verified');
  db.raw.exec('PRAGMA foreign_keys=OFF');
  const original = one("SELECT committed_at_ms,proposal_id,approval_id FROM memory_receipts WHERE request_id='r1'");
  for (const [column, value] of [['committed_at_ms', original.committed_at_ms + 7], ['proposal_id', 'forged-proposal'], ['approval_id', 'forged-approval'], ['version', 9], ['operation', 'delete']]) {
    const before = one(`SELECT ${column} AS v FROM memory_receipts WHERE request_id='r1'`).v;
    db.raw.prepare(`UPDATE memory_receipts SET ${column}=? WHERE request_id='r1'`).run(value);
    const r = await verify();
    assert.equal(r.status, 'tampered', column);
    assert.ok(codes(r).includes('SIGNATURE_INVALID'), column);
    db.raw.prepare(`UPDATE memory_receipts SET ${column}=? WHERE request_id='r1'`).run(before);
    assert.equal((await verify()).status, 'verified', column);
  }
  // fact_id: swapping the redacted receipt onto another fact is a signature failure too
  db.raw.prepare("UPDATE memory_receipts SET fact_id='fact-b' WHERE request_id='r1'").run();
  assert.ok(codes(await verify()).includes('SIGNATURE_INVALID'));
  db.raw.prepare("UPDATE memory_receipts SET fact_id='fact-a' WHERE request_id='r1'").run();
  assert.equal((await verify()).status, 'verified');
});

test('H4: verifyFactAttestation includePayload returns the authenticated payload only when verified', async () => {
  const r1 = await write(put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(r1);
  const plain = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1);
  assert.equal(plain.status, 'verified'); assert.equal('verified_payload' in plain, false);
  assert.equal('verified_payload' in await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { includePayload: false }), false);
  const full = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { includePayload: true });
  assert.equal(full.status, 'verified');
  assert.equal(full.verified_payload.content, 'Fictional alpha note.');
  assert.equal(full.verified_payload.fact_id, 'fact-a');
  const payload = JSON.parse(one("SELECT payload_json FROM memory_versions WHERE fact_id='fact-a'").payload_json);
  assert.deepEqual(full.verified_payload, payload);
  db.raw.prepare("UPDATE memory_versions SET payload_json=replace(payload_json,'alpha','forged') WHERE fact_id='fact-a'").run();
  const bad = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { includePayload: true });
  assert.equal(bad.status, 'tampered'); assert.equal('verified_payload' in bad, false);
});

test('N3 local: purge redacts the receipt actor and any later SQL alteration of it is tampered', async () => {
  const [r1, r2] = [await write(put('r1', 'fact-a', 'Fictional alpha note.')), await write(put('r2', 'fact-b', 'Fictional beta note.'))];
  await sign(r1); await sign(r2);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-a' });
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-a', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 2000 });
  assert.equal(one("SELECT actor FROM memory_receipts WHERE request_id='r1'").actor, 'purged');
  assert.equal((await verify()).status, 'verified');
  db.raw.prepare("UPDATE memory_receipts SET actor='ALTERED' WHERE request_id='r1'").run();
  const r = await verify();
  assert.equal(r.status, 'tampered');
  assert.ok(codes(r).includes('CHAIN_HASH_MISMATCH'));
  db.raw.prepare("UPDATE memory_receipts SET actor='purged' WHERE request_id='r1'").run();
  assert.equal((await verify()).status, 'verified');
});

test('H4: verifyFactAttestation includePayload also returns verified_meta (actor, recorded_at_utc)', async () => {
  const r1 = await write(put('r1', 'fact-a', 'Fictional alpha note.'));
  await sign(r1);
  const v = await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1, { includePayload: true });
  assert.equal(v.status, 'verified');
  assert.equal(typeof v.verified_meta.actor, 'string');
  assert.match(v.verified_meta.recorded_at_utc, /^\d{4}-\d\d-\d\dT/);
  assert.equal((await verifyFactAttestation(db, OWNER, COL, 'fact-a', 1)).verified_meta, undefined);
});

test('N3: mixed history (unsigned v1, signed v2, signed purge) is never verified; altered markers are tampered', async () => {
  await write(put('m1', 'fact-m', 'Fictional mixed note.'));
  const m2 = await write(put('m2', 'fact-m', 'Fictional mixed note, revised.', 1));
  await sign(m2);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-m' });
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-m', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 2000 });
  // (a) untouched: partial, v1 flagged unsigned, never verified
  let r = await verify();
  assert.equal(r.status, 'partial'); assert.equal(r.ok, false); assert.equal(r.unsigned_count, 1);
  assert.ok(r.issues.some(i => i.code === 'UNSIGNED_RECEIPT' && i.request_id === 'm1'));
  assert.ok(!codes(r).includes('CHAIN_HASH_MISMATCH'));
  // (b) altered actor on the unsigned redacted receipt: tampered
  db.raw.prepare("UPDATE memory_receipts SET actor='ALTERED' WHERE request_id='m1'").run();
  r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('CHAIN_HASH_MISMATCH'));
  db.raw.prepare("UPDATE memory_receipts SET actor='purged' WHERE request_id='m1'").run();
  assert.equal((await verify()).status, 'partial');
  // (c) altered actor on the signed receipt: tampered
  db.raw.prepare("UPDATE memory_receipts SET actor='ALTERED' WHERE request_id='m2'").run();
  r = await verify();
  assert.equal(r.status, 'tampered'); assert.ok(codes(r).includes('CHAIN_HASH_MISMATCH'));
  db.raw.prepare("UPDATE memory_receipts SET actor='purged' WHERE request_id='m2'").run();
  assert.equal((await verify()).status, 'partial');
});

test('N3: when every receipt and the purge are signed the chain stays verified', async () => {
  const m1 = await write(put('m1', 'fact-m', 'Fictional mixed note.'));
  await sign(m1);
  const id2 = await write(put('m2', 'fact-m', 'Fictional mixed note, revised.', 1));
  await sign(id2);
  await purgeFact(db, owner, { collection: COL, fact_id: 'fact-m' });
  await attachPurgeAttestation(db, { owner_id: OWNER, collection_id: COL, fact_id: 'fact-m', key_id: kp.key_id, private_jwk: kp.private_jwk, signed_at_ms: 2000 });
  const r = await verify();
  assert.equal(r.status, 'verified'); assert.equal(r.unsigned_count, 0);
});

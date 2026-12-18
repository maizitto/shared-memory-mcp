// JS <-> Swift cross test for the presence signer (read-only use of src/). Fictional data and an in-memory software key only.
// Run: node scripts/macos/tests/presence-signer-cross.test.mjs   (compiles the Swift helper into os.tmpdir(); macOS + swiftc only)
// Override the binary with PRESENCE_SIGNER_TEST_BIN=/path/to/signer-tests (built from scripts/macos/tests/main.swift).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalReceiptInput, canonicalSignaturePayload, generateOwnerKeyPair, publicKeyFingerprint, receiptEnvelope, verifyChainHashSignature, verifyEnvelope } from '../../../src/memory/attestation.mjs';
import { hash } from '../../../src/memory/ledger.mjs';

const root = resolve(fileURLToPath(import.meta.url), '../../../..');
const FORMAT = 'shared-memory-presence-signer-v1';

function helperBinary() {
  if (process.env.PRESENCE_SIGNER_TEST_BIN) return process.env.PRESENCE_SIGNER_TEST_BIN;
  const out = join(mkdtempSync(join(tmpdir(), 'presence-signer-')), 'signer-tests');
  execFileSync('swiftc', ['-O', '-swift-version', '5', '-target', `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos13.0`,
    join(root, 'scripts/macos/tests/main.swift'), join(root, 'scripts/macos/app/StudioKeychainSigner.swift'), '-o', out], { stdio: 'inherit' });
  return out;
}

/** One helper process = one signing session; returns request(obj) -> parsed JSON response line. */
function session(bin, privateD) {
  const child = spawn(bin, ['--serve', privateD], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = []; const waiters = []; let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk;
    let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); const w = waiters.shift(); if (w) w(JSON.parse(l)); else lines.push(JSON.parse(l)); }
  });
  const closed = new Promise(res => child.on('close', res));
  return {
    request(obj) { child.stdin.write(JSON.stringify({ format: FORMAT, ...obj }) + '\n'); return lines.length ? Promise.resolve(lines.shift()) : new Promise(res => waiters.push(res)); },
    end() { child.stdin.end(); return closed; },
  };
}

// Fictional ledger objects built exactly like ledger.mjs / attestation.mjs do.
const owner = 'owner-cross', collection = 'notes-cross';
const command = { collection, request_id: 'req-cross-1', fact_id: 'fact-cross-1', operation: 'put', expected_version: 0,
  content: 'Fictional: the cross-test bakery opens at 7 — "quotes", \\backslash, é, 日本.', source: 'cross-test',
  observed_at: '2026-01-01T00:00:00.000Z', valid_from: '2026-01-01T00:00:00.000Z', expires_at: null };
const P = JSON.stringify({ owner_id: owner, ...command });
const D = await hash(P);
const receipt = { owner_id: owner, collection_id: collection, request_id: command.request_id, digest: D, proposal_id: 'prop-cross-1',
  approval_id: 'appr-cross-1', fact_id: command.fact_id, operation: 'put', version: 1, actor: 'actor-cross', committed_at_ms: 1767225600000 };
const prevHash = '0'.repeat(64);
const R = canonicalReceiptInput(receipt, prevHash);
const chainHash = await hash(R);

const pair = await generateOwnerKeyPair();
const att = { chain_hash: chainHash, prev_hash: prevHash, seq: 1, key_id: pair.key_id, alg: 'ES256', signed_at_ms: 1767225601000 };
const env = receiptEnvelope(att, receipt);
const E = canonicalSignaturePayload(env);

const bin = helperBinary();
assert.ok(existsSync(bin), 'helper binary exists');

// 1. happy path: Swift signs, JS verifies (WebCrypto) with both verifyEnvelope and verifyChainHashSignature on the digest.
{
  const s = session(bin, pair.private_jwk.d);
  const a = await s.request({ op: 'authorize', proposal_payload: P, proposal_digest: D });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.digest_prefix, D.slice(0, 12));
  // B3 (P1/P2): exact authorize response shape; key_fingerprint equals the JS fingerprint of the signing key's public JWK.
  assert.deepEqual(Object.keys(a).sort(), ['authorization_id', 'digest_prefix', 'expires_at_ms', 'format', 'key_fingerprint', 'ok']);
  assert.match(a.key_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(a.key_fingerprint, await publicKeyFingerprint(pair.public_jwk), 'Swift fingerprint === publicKeyFingerprint(public_jwk)');
  assert.ok(Number.isSafeInteger(a.expires_at_ms), 'expires_at_ms is an integer');
  const ttlMs = a.expires_at_ms - Date.now();
  assert.ok(ttlMs > 110_000 && ttlMs <= 120_000, `expires_at_ms is ~now+120s (got ${ttlMs} ms)`);
  const r = await s.request({ op: 'sign', authorization_id: a.authorization_id, receipt_input: R, envelope: E });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.signature_digest, await hash(E));
  assert.match(r.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(await verifyEnvelope(pair.public_jwk, env, r.signature), true, 'verifyEnvelope accepts the Swift signature');
  assert.equal(await verifyChainHashSignature(pair.public_jwk, r.signature_digest, r.signature), true);
  assert.equal(await verifyEnvelope(pair.public_jwk, { ...env, version: 2 }, r.signature), false, 'tampered envelope fails');
  await s.end(); // process exits after one signature
}

// 1b. a different signing key yields a different fingerprint than the one expected for `pair` (the bridge would refuse it).
{
  const other = await generateOwnerKeyPair();
  const s = session(bin, other.private_jwk.d);
  const a = await s.request({ op: 'authorize', proposal_payload: P, proposal_digest: D });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.key_fingerprint, await publicKeyFingerprint(other.public_jwk));
  assert.notEqual(a.key_fingerprint, await publicKeyFingerprint(pair.public_jwk), 'other key: fingerprint differs from the expected key');
  const r = await s.request({ op: 'sign', authorization_id: a.authorization_id, receipt_input: R, envelope: E });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await verifyEnvelope(pair.public_jwk, env, r.signature), false, 'signature from the other key does not verify under the expected key');
  assert.equal(await verifyEnvelope(other.public_jwk, env, r.signature), true);
  await s.end();
}

// 1c. the caller cannot inject the fingerprint (or anything else) into authorize: unknown fields are refused, nothing is prompted.
{
  const s = session(bin, pair.private_jwk.d);
  const a = await s.request({ op: 'authorize', proposal_payload: P, proposal_digest: D, key_fingerprint: 'a'.repeat(64) });
  assert.deepEqual(a, { ok: false, format: FORMAT, code: 'INVALID_REQUEST' });
  await s.end();
}

// 2. tampering is refused by Swift with stable codes
async function expectRefusal(label, authorizeArgs, signArgs, authCode, signCode) {
  const s = session(bin, pair.private_jwk.d);
  const a = await s.request({ op: 'authorize', ...authorizeArgs });
  if (authCode) { assert.equal(a.ok, false, label); assert.equal(a.code, authCode, label); await s.end(); return; }
  assert.equal(a.ok, true, label);
  const r = await s.request({ op: 'sign', authorization_id: a.authorization_id, ...signArgs });
  assert.equal(r.ok, false, label); assert.equal(r.code, signCode, label);
  await s.end();
}
const okAuth = { proposal_payload: P, proposal_digest: D };
await expectRefusal('P tampered', { proposal_payload: P.replace('7', '9'), proposal_digest: D }, {}, 'DIGEST_MISMATCH');
const evilReceipt = { ...receipt, fact_id: 'fact-evil' };
const evilR = canonicalReceiptInput(evilReceipt, prevHash);
await expectRefusal('R re-targeted to another fact', okAuth,
  { receipt_input: evilR, envelope: canonicalSignaturePayload(receiptEnvelope({ ...att, chain_hash: await hash(evilR) }, evilReceipt)) }, null, 'RECEIPT_MISMATCH');
await expectRefusal('E chain_hash not from R', okAuth,
  { receipt_input: R, envelope: canonicalSignaturePayload({ ...env, chain_hash: 'f'.repeat(64) }) }, null, 'CHAIN_HASH_MISMATCH');
await expectRefusal('E version differs from R', okAuth,
  { receipt_input: R, envelope: canonicalSignaturePayload({ ...env, version: 2 }) }, null, 'ENVELOPE_MISMATCH');
const otherDigestReceipt = { ...receipt, digest: 'a'.repeat(64) };
const otherR = canonicalReceiptInput(otherDigestReceipt, prevHash);
await expectRefusal('R carries another digest', okAuth,
  { receipt_input: otherR, envelope: canonicalSignaturePayload(receiptEnvelope({ ...att, chain_hash: await hash(otherR) }, otherDigestReceipt)) }, null, 'DIGEST_MISMATCH');

// 3. B2: version must be expected_version + 1; duplicate keys (also via escapes) in R / E / P are refused.
const wrongVersionReceipt = { ...receipt, version: 2 };
const wrongVersionR = canonicalReceiptInput(wrongVersionReceipt, prevHash);
await expectRefusal('R version is expected_version + 2', okAuth,
  { receipt_input: wrongVersionR, envelope: canonicalSignaturePayload(receiptEnvelope({ ...att, chain_hash: await hash(wrongVersionR) }, wrongVersionReceipt)) }, null, 'RECEIPT_MISMATCH');
const dupR = R.replace('"version":1', '"version":1,"version":1');
assert.notEqual(dupR, R, 'fixture: R contains version');
await expectRefusal('duplicate key in R', okAuth,
  { receipt_input: dupR, envelope: canonicalSignaturePayload({ ...env, chain_hash: await hash(dupR) }) }, null, 'INVALID_REQUEST');
const escDupR = R.replace('"fact_id"', '"fact\\u005fid":"x","fact_id"');
assert.notEqual(escDupR, R, 'fixture: R contains fact_id');
await expectRefusal('escape-equivalent duplicate key in R', okAuth,
  { receipt_input: escDupR, envelope: canonicalSignaturePayload({ ...env, chain_hash: await hash(escDupR) }) }, null, 'INVALID_REQUEST');
const dupE = E.replace('"version":1', '"version":1,"version":1');
assert.notEqual(dupE, E, 'fixture: E contains version');
await expectRefusal('duplicate key in E', okAuth, { receipt_input: R, envelope: dupE }, null, 'INVALID_REQUEST');
const escDupP = P.replace(/}$/, ',"fact\\u005fid":"fact-evil"}');
await expectRefusal('escape-equivalent duplicate key in P (valid digest)', { proposal_payload: escDupP, proposal_digest: await hash(escDupP) }, {}, 'INVALID_REQUEST');

console.log('presence-signer cross test: OK');

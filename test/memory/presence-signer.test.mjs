/** Lot F 0.9.2: JS presence-signer protocol bridge and opt-in single-proposal approval integration with a fake helper. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb, LOCAL_OWNER } from '../../local/db.mjs';
import { ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import {
  createPresenceSigner, presenceProposalPayload, approveWithPresence,
  PRESENCE_SIGNER_FORMAT, PRESENCE_MAX_PROPOSAL_BYTES, PRESENCE_MAX_RECEIPT_BYTES, PRESENCE_COMMIT_MARGIN_MS
} from '../../local/presence-signer.mjs';
import { approve, approveShown, reviseAndApprove } from '../../local/review.mjs';
import { inboxApprove, inboxApproveAll, inboxEdit, purgeFactDirect, saveFactDirect } from '../../local/studio/actions.mjs';
import { loadSigningFailures } from '../../local/signing-trace.mjs';
import { createLocalKey } from '../../local/keys.mjs';
import { proposeFact, hash } from '../../src/memory/ledger.mjs';
import {
  generateOwnerKeyPair, registerOwnerKey, revokeOwnerKey, publicKeyFingerprint, signChainHash, verifyCollectionChain,
  verifyFactAttestation, canonicalReceiptInput, computeChainHash, receiptEnvelope, canonicalSignaturePayload,
  verifyEnvelope, verifyChainHashSignature
} from '../../src/memory/attestation.mjs';

const ATTESTATION_URL = new URL('../../src/memory/attestation.mjs', import.meta.url).href;
const LEDGER_URL = new URL('../../src/memory/ledger.mjs', import.meta.url).href;
const owner = ownerPrincipal({ collections: ['shared'] });
const writer = assistantPrincipal({ client: 'presence-test', collections: ['shared'] });
let dir, helperPath, configCounter = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'presence-signer-'));
  helperPath = join(dir, 'fake-presence-helper.mjs');
  const source = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { hash } from ${JSON.stringify(LEDGER_URL)};
import { publicKeyFingerprint, signChainHash } from ${JSON.stringify(ATTESTATION_URL)};
const mode = process.argv[2];
const config = JSON.parse(readFileSync(process.argv[3], 'utf8'));
if (config.pidFile) writeFileSync(config.pidFile, String(process.pid));
if (config.envFile) writeFileSync(config.envFile, Object.keys(process.env).sort().join('\n'));
const log = line => { if (config.logFile) appendFileSync(config.logFile, line + '\n'); };
const write = obj => process.stdout.write(JSON.stringify({ format: 'shared-memory-presence-signer-v1', ...obj }) + '\n');
let authOk = false, signed = false;
const authId = 'a'.repeat(32);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
async function handle(line) {
  const req = JSON.parse(line);
  log(req.op);
  if (req.op === 'authorize') {
    if (config.stageFile) writeFileSync(config.stageFile, 'authorize');
    if (mode === 'hang-authorize') return;
    if (mode === 'crash-authorize') process.exit(3);
    if (mode === 'malformed-json') { process.stdout.write('not-json\n'); return; }
    if (mode === 'oversize-response') { process.stdout.write('x'.repeat(300 * 1024) + '\n'); return; }
    if (mode === 'wrong-format') { process.stdout.write(JSON.stringify({ format: 'other', ok: true, authorization_id: authId, digest_prefix: req.proposal_digest.slice(0, 12) }) + '\n'); return; }
    if (mode === 'cancel-auth') { write({ ok: false, code: 'USER_CANCELLED' }); return; }
    if (mode === 'delay-authorize') await new Promise(resolve => setTimeout(resolve, 150));
    if (await hash(req.proposal_payload) !== req.proposal_digest) { write({ ok: false, code: 'DIGEST_MISMATCH' }); return; }
    authOk = true;
    const prefix = mode === 'wrong-prefix' ? '0'.repeat(12) : req.proposal_digest.slice(0, 12);
    const { kty, crv, x, y } = config.private_jwk;
    const auth = { ok: true, authorization_id: authId, digest_prefix: prefix, expires_at_ms: Date.now() + 120000,
      key_fingerprint: await publicKeyFingerprint({ kty, crv, x, y }) };
    write(auth);
    return;
  }
  if (req.op === 'sign') {
    if (config.stageFile) writeFileSync(config.stageFile, 'sign');
    if (mode === 'hang-sign') return;
    if (mode === 'crash-sign') process.exit(4);
    if (mode === 'delay-sign') await new Promise(resolve => setTimeout(resolve, 300));
    if (mode === 'cancel-sign') { write({ ok: false, code: 'USER_CANCELLED' }); return; }
    if (mode === 'error-sign') { write({ ok: false, code: 'PRESENCE_UNAVAILABLE' }); return; }
    if (!authOk || req.authorization_id !== authId) { write({ ok: false, code: 'INVALID_REQUEST' }); return; }
    if (signed) { write({ ok: false, code: 'AUTH_REUSED' }); return; }
    const digest = await hash(req.envelope);
    let signature = await signChainHash(config.private_jwk, digest);
    let responseDigest = digest;
    if (mode === 'bad-signature') signature = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    if (mode === 'wrong-envelope-signature') signature = await signChainHash(config.private_jwk, 'f'.repeat(64));
    if (mode === 'wrong-signature-digest') responseDigest = '0'.repeat(64);
    signed = true;
    write({ ok: true, signature, signature_digest: responseDigest });
    if (mode !== 'stay-alive-after-sign') setTimeout(() => process.exit(0), 5).unref?.();
    return;
  }
  write({ ok: false, code: 'INVALID_REQUEST' });
}
rl.on('line', line => { chain = chain.then(() => handle(line)).catch(() => write({ ok: false, code: 'SIGNING_FAILED' })); });
`;
  await writeFile(helperPath, source, { mode: 0o600 });
  configCounter = 0;
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function configFor(pair, extra = {}) {
  const path = join(dir, `helper-config-${++configCounter}.json`);
  await writeFile(path, JSON.stringify({ private_jwk: pair.private_jwk, logFile: join(dir, 'helper.log'), ...extra }), { mode: 0o600 });
  return path;
}
const expectedKeyOf = pair => ({ key_id: pair.key_id, public_jwk: pair.public_jwk });
function presenceFor(mode, configPath, expectedKey, extra = {}) {
  return { command: process.execPath, args: [helperPath, mode, configPath], expectedKey, presenceTimeoutMs: 2000, ...extra };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFile(path, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { return await readFile(path, 'utf8'); } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${path}`);
    await sleep(10);
  }
}
async function waitDead(pid, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); } catch { return true; }
    if (Date.now() > end) return false;
    await sleep(10);
  }
}
async function proposalFor(db, factId = 'presence.fact', content = 'Fictional presence approval content.') {
  const p = await proposeFact(db, writer, { collection: 'shared', fact_id: factId, operation: 'put', expected_version: 0, content,
    source: 'fictional presence test', observed_at: '2020-01-01', valid_from: '2020-01-01' });
  return { id: p.proposal_id, collection: 'shared', digest: p.digest, command: p.command, problem: null, explicit_conflicts: [] };
}
async function registerPair(db) {
  const pair = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional presence key' });
  return pair;
}
async function snapshotTables(db) {
  const tables = ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts',
    'memory_receipt_attestations', 'memory_purges', 'memory_purge_attestations', 'memory_chain_links', 'memory_index_jobs',
    'memory_local_signing_failures'];
  const out = {};
  for (const table of tables) out[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
  return JSON.stringify(out);
}
function sampleProtocol(pair) {
  const owner_id = 'owner-demo', collection = 'notes';
  const command = { collection, request_id: 'req-1', fact_id: 'fact-1', operation: 'put', expected_version: 0,
    content: 'Fictional presence protocol content.', source: 'fictional', observed_at: '2020-01-01T00:00:00.000Z',
    valid_from: '2020-01-01T00:00:00.000Z', expires_at: null };
  const P = presenceProposalPayload(owner_id, command);
  const D = hash(P);
  const receipt = { owner_id, collection_id: collection, request_id: 'req-1', digest: null, proposal_id: 'prop-1', approval_id: 'appr-1',
    fact_id: 'fact-1', operation: 'put', version: 1, actor: 'actor', committed_at_ms: 1767225600000 };
  const prev = '0'.repeat(64);
  return { owner_id, collection, command, P, D, receipt, prev };
}

test('presence protocol: minimal env, authorize/sign same process, signature verification, one signature and strict limits', async () => {
  const pair = await generateOwnerKeyPair();
  const envFile = join(dir, 'helper-env.txt'), pidFile = join(dir, 'helper.pid'), logFile = join(dir, 'helper.log');
  const configPath = await configFor(pair, { envFile, pidFile, logFile });
  const sample = sampleProtocol(pair);
  sample.D = await hash(sample.P);
  sample.receipt.digest = sample.D;
  const R = canonicalReceiptInput(sample.receipt, sample.prev);
  const chainHash = await computeChainHash(sample.receipt, sample.prev);
  const envelope = receiptEnvelope({ chain_hash: chainHash, prev_hash: sample.prev, seq: 1, key_id: pair.key_id, alg: 'ES256', signed_at_ms: 1767225601000 }, sample.receipt);
  const E = canonicalSignaturePayload(envelope);

  const prevEnv = { pass: process.env.SHARED_MEMORY_KEY_PASSPHRASE, token: process.env.SHARED_MEMORY_SYNC_TOKEN, custom: process.env.FICTIONAL_CUSTOM_SECRET };
  process.env.SHARED_MEMORY_KEY_PASSPHRASE = 'fictional-env-pass-secret';
  process.env.SHARED_MEMORY_SYNC_TOKEN = 'fictional-env-sync-secret';
  process.env.FICTIONAL_CUSTOM_SECRET = 'fictional-custom-secret';
  let bridge;
  try {
    bridge = createPresenceSigner({ command: process.execPath, args: [helperPath, 'normal', configPath], expectedPublicJwk: pair.public_jwk, presenceTimeoutMs: 2000 });
    const auth = await bridge.authorize(sample.P, sample.D);
    assert.equal(auth.authorization_id, 'a'.repeat(32));
    assert.equal(auth.digest_prefix, sample.D.slice(0, 12));
    assert.equal(auth.key_fingerprint, await publicKeyFingerprint(pair.public_jwk));
    const signed = await bridge.sign(auth.authorization_id, R, E);
    assert.equal(signed.signature_digest, await hash(E));
    assert.equal(await verifyEnvelope(pair.public_jwk, envelope, signed.signature), true);
    assert.equal(await verifyChainHashSignature(pair.public_jwk, await hash(E), signed.signature), true);
    assert.equal(bridge.state, 'signed');
    await assert.rejects(bridge.sign(auth.authorization_id, R, E), error => error.code === 'AUTH_REUSED');
    await assert.rejects(bridge.authorize(sample.P, sample.D), error => error.code === 'PRESENCE_SIGNER_PROTOCOL_INVALID');
    await bridge.dispose();
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.equal(await waitDead(pid), true, 'helper process killed/cleaned after signature');
    const envKeys = (await readFile(envFile, 'utf8')).split('\n');
    assert.equal(envKeys.includes('SHARED_MEMORY_KEY_PASSPHRASE'), false);
    assert.equal(envKeys.includes('SHARED_MEMORY_SYNC_TOKEN'), false);
    assert.equal(envKeys.includes('FICTIONAL_CUSTOM_SECRET'), false);
    assert.equal(envKeys.includes('PATH') || envKeys.includes('HOME'), true, 'minimal environment keeps allowlisted basics only');
    assert.deepEqual((await readFile(logFile, 'utf8')).trim().split('\n'), ['authorize', 'sign']);
  } finally {
    try { await bridge?.dispose(); } catch { /* done */ }
    for (const [key, value] of [['SHARED_MEMORY_KEY_PASSPHRASE', prevEnv.pass], ['SHARED_MEMORY_SYNC_TOKEN', prevEnv.token], ['FICTIONAL_CUSTOM_SECRET', prevEnv.custom]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }

  // Input/frame/response limits and malformed/tampered responses fail closed.
  const oversizedP = 'x'.repeat(PRESENCE_MAX_PROPOSAL_BYTES + 1);
  const oversizedBridge = createPresenceSigner({ command: process.execPath, args: [helperPath, 'normal', configPath], expectedPublicJwk: pair.public_jwk });
  await assert.rejects(oversizedBridge.authorize(oversizedP, await hash(oversizedP)), error => error.code === 'INPUT_TOO_LARGE');
  await oversizedBridge.dispose();
  const largeEntity = 'x'.repeat(PRESENCE_MAX_RECEIPT_BYTES + 1);
  const largeBridge = createPresenceSigner({ command: process.execPath, args: [helperPath, 'normal', configPath], expectedPublicJwk: pair.public_jwk });
  const largeAuth = await largeBridge.authorize(sample.P, sample.D);
  await assert.rejects(largeBridge.sign(largeAuth.authorization_id, largeEntity, E), error => error.code === 'INPUT_TOO_LARGE');
  await largeBridge.dispose();
  await assert.rejects(createPresenceSigner({ command: process.execPath, args: [helperPath, 'normal', configPath], expectedPublicJwk: pair.public_jwk }).authorize('wrong', '0'.repeat(64)), error => error.code === 'DIGEST_MISMATCH');

  const expectAuthorizeFailure = async (mode, expectedCode) => {
    const bridge = createPresenceSigner({ command: process.execPath, args: [helperPath, mode, configPath], expectedPublicJwk: pair.public_jwk });
    await assert.rejects(bridge.authorize(sample.P, sample.D), error => error.code === expectedCode, mode);
    await bridge.dispose();
  };
  await expectAuthorizeFailure('malformed-json', 'PRESENCE_SIGNER_PROTOCOL_INVALID');
  await expectAuthorizeFailure('wrong-format', 'PRESENCE_SIGNER_PROTOCOL_INVALID');
  await expectAuthorizeFailure('oversize-response', 'PRESENCE_SIGNER_FRAME_TOO_LARGE');
  await expectAuthorizeFailure('wrong-prefix', 'PRESENCE_SIGNER_PROTOCOL_INVALID');
  await expectAuthorizeFailure('cancel-auth', 'USER_CANCELLED');
  await expectAuthorizeFailure('crash-authorize', 'PRESENCE_SIGNER_FAILED');

  const expectSignFailure = async (mode, expectedCode) => {
    const bridge = createPresenceSigner({ command: process.execPath, args: [helperPath, mode, configPath], expectedPublicJwk: pair.public_jwk });
    const auth = await bridge.authorize(sample.P, sample.D);
    await assert.rejects(bridge.sign(auth.authorization_id, R, E), error => error.code === expectedCode, mode);
    await bridge.dispose();
  };
  await expectSignFailure('cancel-sign', 'USER_CANCELLED');
  await expectSignFailure('error-sign', 'PRESENCE_UNAVAILABLE');
  await expectSignFailure('bad-signature', 'PRESENCE_SIGNER_SIGNATURE_INVALID');
  await expectSignFailure('wrong-envelope-signature', 'PRESENCE_SIGNER_SIGNATURE_INVALID');
  await expectSignFailure('wrong-signature-digest', 'PRESENCE_SIGNER_DIGEST_MISMATCH');
  await expectSignFailure('crash-sign', 'PRESENCE_SIGNER_FAILED');
});

test('presence protocol: phase timeouts, abort/cancel and real child process cleanup', async () => {
  const pair = await generateOwnerKeyPair();
  const sample = sampleProtocol(pair); sample.D = await hash(sample.P); sample.receipt.digest = sample.D;
  const R = canonicalReceiptInput(sample.receipt, sample.prev);
  const envelope = receiptEnvelope({ chain_hash: await computeChainHash(sample.receipt, sample.prev), prev_hash: sample.prev, seq: 1, key_id: pair.key_id, alg: 'ES256', signed_at_ms: 1 }, sample.receipt);
  const E = canonicalSignaturePayload(envelope);

  // Hanging authorize: timeout kills helper.
  const pid1 = join(dir, 'hang-auth.pid');
  const cfg1 = await configFor(pair, { pidFile: pid1 });
  const hangAuth = createPresenceSigner({ command: process.execPath, args: [helperPath, 'hang-authorize', cfg1], expectedPublicJwk: pair.public_jwk, presenceTimeoutMs: 500 });
  await assert.rejects(hangAuth.authorize(sample.P, sample.D), error => error.code === 'PRESENCE_SIGNER_TIMEOUT');
  const pidVal1 = Number(await waitFile(pid1));
  assert.equal(await waitDead(pidVal1), true, 'timeout kills helper');

  // Hanging sign after successful authorize.
  const pid3 = join(dir, 'hang-sign.pid');
  const cfg3 = await configFor(pair, { pidFile: pid3 });
  const hangSign = createPresenceSigner({ command: process.execPath, args: [helperPath, 'hang-sign', cfg3], expectedPublicJwk: pair.public_jwk, signTimeoutMs: 250 });
  const auth3 = await hangSign.authorize(sample.P, sample.D);
  await assert.rejects(hangSign.sign(auth3.authorization_id, R, E), error => error.code === 'PRESENCE_SIGNER_TIMEOUT');
  assert.equal(await waitDead(Number(await waitFile(pid3))), true);

  // AbortSignal cancellation while authorize is pending.
  const pid4 = join(dir, 'abort.pid');
  const cfg4 = await configFor(pair, { pidFile: pid4 });
  const ac = new AbortController();
  const abortable = createPresenceSigner({ command: process.execPath, args: [helperPath, 'hang-authorize', cfg4], expectedPublicJwk: pair.public_jwk, signal: ac.signal });
  const pendingAuth = abortable.authorize(sample.P, sample.D);
  const pidVal4 = Number(await waitFile(pid4));
  ac.abort();
  await assert.rejects(pendingAuth, error => error.code === 'PRESENCE_SIGNER_CANCELLED');
  assert.equal(await waitDead(pidVal4), true);
  await abortable.dispose();

  // Explicit cancel() and dispose() kill the process and reject pending work.
  const pid5 = join(dir, 'cancel.pid');
  const cfg5 = await configFor(pair, { pidFile: pid5 });
  const cancellable = createPresenceSigner({ command: process.execPath, args: [helperPath, 'hang-authorize', cfg5], expectedPublicJwk: pair.public_jwk });
  const pending5 = cancellable.authorize(sample.P, sample.D);
  const pidVal5 = Number(await waitFile(pid5));
  cancellable.cancel();
  await assert.rejects(pending5, error => error.code === 'PRESENCE_SIGNER_CANCELLED');
  assert.equal(await waitDead(pidVal5), true);

  const pid6 = join(dir, 'dispose.pid');
  const cfg6 = await configFor(pair, { pidFile: pid6 });
  const disposable = createPresenceSigner({ command: process.execPath, args: [helperPath, 'stay-alive-after-sign', cfg6], expectedPublicJwk: pair.public_jwk });
  await disposable.authorize(sample.P, sample.D);
  const pidVal6 = Number(await waitFile(pid6));
  await disposable.dispose();
  assert.equal(await waitDead(pidVal6), true);
  await assert.rejects(disposable.sign('a'.repeat(32), R, E), error => error.code === 'PRESENCE_SIGNER_CANCELLED' || error.code === 'PRESENCE_SIGNER_PROTOCOL_INVALID');
});

test('approval integration: authorize before commit, sign after, verified attachment, no new records besides attestation, no generic fallback', async () => {
  const dbPath = join(dir, 'memory.db');
  let db = await openLocalDb(dbPath);
  try {
    const pair = await registerPair(db);
    const configPath = await configFor(pair);
    const pending = await proposalFor(db, 'presence.positive');
    const before = await snapshotTables(db);
    const outcome = await approve(db, pending, owner, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) });
    assert.equal(outcome, 'saved');
    const after = JSON.parse(await snapshotTables(db));
    const beforeObj = JSON.parse(before);
    assert.equal(after.memory_receipt_attestations.length, beforeObj.memory_receipt_attestations.length + 1);
    assert.equal(after.memory_versions.length, beforeObj.memory_versions.length + 1);
    assert.equal(after.memory_receipts.length, beforeObj.memory_receipts.length + 1);
    const att = await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'presence.positive', 1);
    assert.equal(att.status, 'verified');
    assert.equal(att.key_id, pair.key_id);
    assert.equal((await verifyCollectionChain(db, LOCAL_OWNER, 'shared')).status, 'verified');
    const receipt = await db.prepare("SELECT * FROM memory_receipts WHERE fact_id='presence.positive' AND version=1").first();
    const rowAtt = await db.prepare('SELECT * FROM memory_receipt_attestations WHERE request_id=?').bind(receipt.request_id).first();
    assert.equal(rowAtt.key_id, pair.key_id);
    assert.equal(rowAtt.alg, 'ES256');

    // Presence path refuses generic signer/unsigned options and never falls back to keysDir when the helper cancels.
    const p2 = await proposalFor(db, 'presence.bypass');
    const keysDir = join(dir, 'keys');
    await createLocalKey(db, { keysDir, label: 'fictional generic key', passphrase: 'fictional-pass' });
    const snap = await snapshotTables(db);
    await assert.rejects(approve(db, p2, owner, { presence: presenceFor('cancel-auth', configPath, expectedKeyOf(pair)), signer: { key_id: pair.key_id, sign: async () => 'x' } }), error => error.code === 'PRESENCE_BYPASS_NOT_ALLOWED');
    await assert.rejects(approve(db, p2, owner, { presence: presenceFor('cancel-auth', configPath, expectedKeyOf(pair)), unsigned: true }), error => error.code === 'PRESENCE_UNSIGNED_NOT_ALLOWED');
    await assert.rejects(approve(db, p2, owner, { presence: presenceFor('cancel-auth', configPath, expectedKeyOf(pair)), keysDir }), error => error.code === 'USER_CANCELLED');
    assert.equal(await snapshotTables(db), snap, 'refusals/cancellation leave proposal and ledger unchanged');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(p2.id).first()).status, 'pending');

    // Studio single-proposal action honors the same injected flow; direct save with presence works too.
    const p3 = await proposalFor(db, 'presence.studio');
    const studioResult = await inboxApprove(db, owner, { collection: 'shared', proposal_id: p3.id, expected_digest: p3.digest }, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) });
    assert.equal(studioResult.ok, true);
    assert.equal(studioResult.outcome, 'saved');
    assert.equal(studioResult.signed, true);
    assert.equal((await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'presence.studio', 1)).status, 'verified');
    const saved = await saveFactDirect(db, owner, { collection: 'shared', fact_id: 'presence.direct', expected_version: 0, content: 'Fictional direct presence save.' }, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) });
    assert.equal(saved.ok, true);
    assert.equal(saved.signed, true);
    assert.equal((await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'presence.direct', 1)).status, 'verified');
  } finally { db.close(); }
});

test('cancellation before commit leaves proposal pending; post-commit failures record trace, save unsigned and never auto-retry', async () => {
  const dbPath = join(dir, 'memory.db');
  const db = await openLocalDb(dbPath);
  try {
    const pair = await registerPair(db);
    const configPath = await configFor(pair);
    const pending = await proposalFor(db, 'presence.cancel');
    const before = await snapshotTables(db);
    await assert.rejects(approve(db, pending, owner, { presence: presenceFor('cancel-auth', configPath, expectedKeyOf(pair)) }), error => error.code === 'USER_CANCELLED' && !error.saved);
    assert.equal(await snapshotTables(db), before, 'cancellation before commit leaves proposal pending and writes nothing');

    // Post-commit cancellation: receipt committed unsigned, trace recorded, no automatic retry.
    const pending2 = await proposalFor(db, 'presence.postcancel');
    await assert.rejects(approve(db, pending2, owner, { presence: presenceFor('cancel-sign', configPath, expectedKeyOf(pair)) }), error => {
      assert.equal(error.code, 'USER_CANCELLED');
      assert.equal(error.saved?.unsigned, true);
      assert.equal(error.saved?.collection, 'shared');
      return true;
    });
    const receipt2 = await db.prepare("SELECT * FROM memory_receipts WHERE fact_id='presence.postcancel' AND version=1").first();
    assert.ok(receipt2, 'record committed before sign phase');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(pending2.id).first()).status, 'consumed');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(receipt2.request_id).first()).n, 0);
    let failures = await loadSigningFailures(db, LOCAL_OWNER, 'shared');
    assert.equal(failures.receipt.get(receipt2.request_id), 'USER_CANCELLED');
    const logsBeforeReplay = await readFile(join(dir, 'helper.log'), 'utf8').catch(() => '');
    // Replaying approve on the already-consumed proposal is skipped; no helper retry/signature.
    const replay = await approve(db, pending2, owner, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) });
    assert.equal(replay, 'skipped (expired, changed or already decided)');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(receipt2.request_id).first()).n, 0);
    assert.equal(await readFile(join(dir, 'helper.log'), 'utf8').catch(() => ''), logsBeforeReplay);

    // Tampered signature after commit is refused before attaching; trace reason is the verified failure code.
    const pending3 = await proposalFor(db, 'presence.badsig');
    await assert.rejects(approve(db, pending3, owner, { presence: presenceFor('bad-signature', configPath, expectedKeyOf(pair)) }), error => error.code === 'PRESENCE_SIGNER_SIGNATURE_INVALID' && error.saved?.unsigned === true);
    const receipt3 = await db.prepare("SELECT * FROM memory_receipts WHERE fact_id='presence.badsig' AND version=1").first();
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(receipt3.request_id).first()).n, 0);
    failures = await loadSigningFailures(db, LOCAL_OWNER, 'shared');
    assert.equal(failures.receipt.get(receipt3.request_id), 'PRESENCE_SIGNER_SIGNATURE_INVALID');

    // Hanging sign times out after commit, records PRESENCE_SIGNER_TIMEOUT, and leaves the committed receipt unsigned.
    const pending4 = await proposalFor(db, 'presence.timeout');
    await assert.rejects(approve(db, pending4, owner, { presence: presenceFor('hang-sign', configPath, expectedKeyOf(pair), { signTimeoutMs: 250 }) }), error => error.code === 'PRESENCE_SIGNER_TIMEOUT' && error.saved?.unsigned === true);
    const receipt4 = await db.prepare("SELECT * FROM memory_receipts WHERE fact_id='presence.timeout' AND version=1").first();
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(receipt4.request_id).first()).n, 0);
    failures = await loadSigningFailures(db, LOCAL_OWNER, 'shared');
    assert.equal(failures.receipt.get(receipt4.request_id), 'PRESENCE_SIGNER_TIMEOUT');
  } finally { db.close(); }
});

test('key binding, revocation, digest mismatch and unsupported flows are fail-closed', async () => {
  const dbPath = join(dir, 'memory.db');
  const db = await openLocalDb(dbPath);
  try {
    const pair = await registerPair(db);
    const otherPair = await registerPair(db);
    const unknownPair = await generateOwnerKeyPair();
    const configPath = await configFor(pair);

    // Expected public key binding: wrong fingerprint/key, wrong owner, unknown key, tampered proposal.
    const pKey = await proposalFor(db, 'presence.badkey');
    await assert.rejects(approve(db, pKey, owner, { presence: presenceFor('normal', configPath, { key_id: unknownPair.key_id, public_jwk: unknownPair.public_jwk }) }), error => error.code === 'KEY_UNKNOWN');
    await assert.rejects(approve(db, pKey, owner, { presence: presenceFor('normal', configPath, { key_id: pair.key_id, public_jwk: otherPair.public_jwk }) }), error => error.code === 'PRESENCE_KEY_MISMATCH');
    await assert.rejects(approve(db, pKey, owner, { presence: presenceFor('normal', configPath, { ...expectedKeyOf(pair), owner_id: 'other-owner' }) }), error => error.code === 'PRESENCE_KEY_MISMATCH');
    await db.prepare('UPDATE memory_proposals SET payload_json=? WHERE id=?').bind(JSON.stringify({ ...pKey.command, content: 'Fictional altered proposal.' }), pKey.id).run();
    await assert.rejects(approve(db, pKey, owner, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) }), error => error.code === 'PRESENCE_PROPOSAL_MISMATCH');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(pKey.id).first()).status, 'pending');

    // Revoked before authorize refuses without commit.
    const pRev = await proposalFor(db, 'presence.revoked');
    await revokeOwnerKey(db, owner, { key_id: pair.key_id }, Date.now());
    await assert.rejects(approve(db, pRev, owner, { presence: presenceFor('normal', configPath, expectedKeyOf(pair)) }), error => error.code === 'KEY_REVOKED');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(pRev.id).first()).status, 'pending');

    // Fresh key for races.
    const pair2 = await registerPair(db);
    const stageAuth = join(dir, 'stage-auth');
    const cfg2 = await configFor(pair2, { stageFile: stageAuth });

    // Revocation while authorize is waiting: no approval/receipt is committed.
    const pAuthRace = await proposalFor(db, 'presence.authrace');
    const promiseAuth = approve(db, pAuthRace, owner, { presence: presenceFor('delay-authorize', cfg2, expectedKeyOf(pair2)) });
    await waitFile(stageAuth);
    await revokeOwnerKey(db, owner, { key_id: pair2.key_id }, Date.now());
    await assert.rejects(promiseAuth, error => error.code === 'KEY_REVOKED');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(pAuthRace.id).first()).status, 'pending');
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_receipts WHERE fact_id='presence.authrace'").first()).n, 0);

    // Revocation while sign is pending (after commit): unsigned committed receipt + trace KEY_REVOKED, no attach.
    const pair3 = await registerPair(db);
    const stageSign = join(dir, 'stage-sign');
    const cfg3 = await configFor(pair3, { stageFile: stageSign });
    const pSignRace = await proposalFor(db, 'presence.signrace');
    const promiseSign = approve(db, pSignRace, owner, { presence: presenceFor('delay-sign', cfg3, expectedKeyOf(pair3)) });
    await waitFile(stageSign);
    // Stage file is rewritten on authorize then on sign; wait until it says sign.
    for (let i = 0; i < 100 && (await readFile(stageSign, 'utf8')) !== 'sign'; i++) await sleep(5);
    await revokeOwnerKey(db, owner, { key_id: pair3.key_id }, Date.now());
    await assert.rejects(promiseSign, error => error.code === 'KEY_REVOKED' && error.saved?.unsigned === true);
    const receiptSignRace = await db.prepare("SELECT * FROM memory_receipts WHERE fact_id='presence.signrace' AND version=1").first();
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations WHERE request_id=?').bind(receiptSignRace.request_id).first()).n, 0);
    assert.equal((await loadSigningFailures(db, LOCAL_OWNER, 'shared')).receipt.get(receiptSignRace.request_id), 'KEY_REVOKED');

    // Supported single flows are explicitly refused for batch/edit/purge with presence, without writing.
    const unsupported = await proposalFor(db, 'presence.unsupported');
    const snap = await snapshotTables(db);
    const presenceOption = presenceFor('normal', configPath, expectedKeyOf(pair));
    await assert.rejects(approveShown(db, [unsupported], owner, { presence: presenceOption }), error => error.code === 'PRESENCE_FLOW_UNSUPPORTED');
    await assert.rejects(reviseAndApprove(db, unsupported, 'Fictional edit.', owner, { presence: presenceOption }), error => error.code === 'PRESENCE_FLOW_UNSUPPORTED');
    const batch = await inboxApproveAll(db, owner, { collection: 'shared', items: [`${unsupported.id}:${unsupported.digest}`] }, { presence: presenceOption });
    assert.equal(batch.ok, false); assert.equal(batch.code, 'PRESENCE_FLOW_UNSUPPORTED');
    const edit = await inboxEdit(db, owner, { collection: 'shared', proposal_id: unsupported.id, expected_digest: unsupported.digest, content: 'Fictional edit.' }, { presence: presenceOption });
    assert.equal(edit.ok, false); assert.equal(edit.code, 'PRESENCE_FLOW_UNSUPPORTED');
    const purge = await purgeFactDirect(db, owner, { collection: 'shared', fact_id: 'presence.positive', expected_version: 1, confirm: 'permanent' }, { presence: presenceOption });
    assert.equal(purge.ok, false); assert.equal(purge.code, 'PRESENCE_FLOW_UNSUPPORTED');
    assert.equal((await db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(unsupported.id).first()).status, 'pending');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purges').first()).n, 0);
    assert.ok(snap.length > 0);
  } finally { db.close(); }
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// Protocol barriers and injected clocks: no sleeps or assumptions about scheduling.
async function controlledHelper(pair, { presenceTimeoutMs = 5000, signTimeoutMs = 5000, signal } = {}) {
  const auth = deferred(), sign = deferred(), requests = [], kills = [];
  const fingerprint = await publicKeyFingerprint(pair.public_jwk);
  const time = { wall: Date.now(), mono: 0 };
  const expiresAt = time.wall + 120_000;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.stdin.write = line => {
    const request = JSON.parse(line);
    requests.push(request.op);
    (request.op === 'authorize' ? auth : sign).resolve(request);
  };
  child.kill = sig => { kills.push(sig); queueMicrotask(() => child.emit('close', null, sig)); };
  const frame = fields => Buffer.from(JSON.stringify({ format: PRESENCE_SIGNER_FORMAT, ok: true, ...fields }) + '\n');
  const emit = bytes => child.stdout.emit('data', bytes);
  const authorizationFrame = (request, override = {}) => frame({ authorization_id: 'a'.repeat(32),
    digest_prefix: request.proposal_digest.slice(0, 12), key_fingerprint: fingerprint, expires_at_ms: expiresAt, ...override });
  const signatureFrame = async request => {
    const signature_digest = await hash(request.envelope);
    return frame({ signature_digest, signature: await signChainHash(pair.private_jwk, signature_digest) });
  };
  return {
    time, requests, kills, auth: auth.promise, sign: sign.promise, emit, authorizationFrame, signatureFrame,
    config: { command: 'fictional-helper', spawnImpl: () => child, presenceTimeoutMs, signTimeoutMs, signal,
      expectedKey: expectedKeyOf(pair), expectedPublicJwk: pair.public_jwk, now: () => time.wall, monotonicNow: () => time.mono },
    authorizeReply(request, override = {}) {
      emit(authorizationFrame(request, override));
    },
    async signReply(request) {
      emit(await signatureFrame(request));
    }
  };
}

function onSecondHeadRead(db, effect) {
  let reads = 0;
  return {
    batch: db.batch.bind(db),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.startsWith('SELECT version,deleted FROM memory_facts')) return statement;
      return { bind(...args) {
        return { async first() {
          const row = await statement.bind(...args).first();
          if (++reads === 2) effect();
          return row;
        } };
      } };
    }
  };
}

test('unsolicited authorization bytes fail before approval, coalesced or delivered later during revalidation', async t => {
  for (const framing of ['coalesced duplicate', 'separate duplicate', 'separate unterminated prefix']) await t.test(framing, async () => {
    const db = await openLocalDb(join(dir, 'memory.db'));
    try {
      const pair = await registerPair(db);
      const proposal = await proposalFor(db);
      const before = await snapshotTables(db);
      const helper = await controlledHelper(pair);
      let frame;
      const checkedDb = onSecondHeadRead(db, () => {
        if (framing === 'coalesced duplicate') return;
        helper.emit(framing === 'separate duplicate' ? frame : frame.subarray(0, 1));
      });
      const result = approveWithPresence(checkedDb, proposal, owner, { presence: helper.config });
      // Capture the would-be sign request as well: settle the flow even if a regression commits.
      const outcome = result.then(value => ({ value }), error => ({ error }));
      frame = helper.authorizationFrame(await helper.auth);
      if (framing === 'coalesced duplicate') helper.emit(Buffer.concat([frame, frame]));
      else {
        // A valid first frame really can cross a chunk boundary; the idle byte is later.
        helper.emit(frame.subarray(0, 1));
        helper.emit(frame.subarray(1));
      }
      const competing = await Promise.race([outcome, helper.sign.then(sign => ({ sign }))]);
      if (competing.sign) await helper.signReply(competing.sign);
      const { error } = await outcome;
      assert.equal(await snapshotTables(db), before, 'not even an approval, unsigned receipt or failure trace may be written');
      assert.equal(error?.code, 'PRESENCE_SIGNER_PROTOCOL_INVALID');
      assert.equal(error.saved, undefined);
      assert.deepEqual(helper.requests, ['authorize']);
      assert.deepEqual(helper.kills, ['SIGTERM']);
    } finally { db.close(); }
  });
});

test('unsolicited signature bytes fail while the first signature is being verified', async t => {
  for (const framing of ['coalesced duplicate', 'separate duplicate', 'separate unterminated prefix']) await t.test(framing, async () => {
    const pair = await generateOwnerKeyPair();
    const helper = await controlledHelper(pair);
    const bridge = createPresenceSigner(helper.config);
    try {
      const sample = sampleProtocol(pair);
      const auth = bridge.authorize(sample.P, await sample.D);
      helper.authorizeReply(await helper.auth);
      const pending = bridge.sign((await auth).authorization_id, '{}', '{}');
      const rejected = assert.rejects(pending, { code: 'PRESENCE_SIGNER_PROTOCOL_INVALID' });
      const frame = await helper.signatureFrame(await helper.sign);
      if (framing === 'coalesced duplicate') helper.emit(Buffer.concat([frame, frame]));
      else {
        helper.emit(frame);
        // The first response has resolved sendRequest. Let sign enter asynchronous verification.
        await Promise.resolve();
        assert.equal(bridge.state, 'verifying');
        helper.emit(framing === 'separate duplicate' ? frame : frame.subarray(0, 1));
      }
      await rejected;
      assert.equal(bridge.state, 'failed');
      assert.deepEqual(helper.requests, ['authorize', 'sign']);
      assert.deepEqual(helper.kills, ['SIGTERM']);
    } finally { await bridge.dispose(); }
  });
});

test('P1/P3: mismatched, missing or malformed authorization and escaped lone surrogates never write', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  try {
    const pair = await registerPair(db);
    const wrongPair = await generateOwnerKeyPair();
    const proposal = await proposalFor(db);
    const malformedProposal = await proposalFor(db, 'presence.invalid-unicode', 'Fictional unpaired \ud800');
    const before = await snapshotTables(db);
    const wrongKeyConfig = await configFor(wrongPair);
    await assert.rejects(approveWithPresence(db, proposal, owner, { presence: presenceFor('normal', wrongKeyConfig, expectedKeyOf(pair)) }),
      { code: 'PRESENCE_KEY_MISMATCH' });
    assert.equal((await readFile(join(dir, 'helper.log'), 'utf8')).trim(), 'authorize');
    for (const fields of [{ key_fingerprint: undefined }, { key_fingerprint: 'A'.repeat(64) }, { expires_at_ms: undefined },
      { expires_at_ms: '120000' }, { expires_at_ms: 1.5 }, { authorization_id: null }]) {
      const helper = await controlledHelper(pair);
      const result = approveWithPresence(db, proposal, owner, { presence: helper.config });
      const rejected = assert.rejects(result, error => error.code === 'PRESENCE_SIGNER_PROTOCOL_INVALID' && !error.saved);
      helper.authorizeReply(await helper.auth, fields);
      await rejected;
      assert.deepEqual(helper.requests, ['authorize']);
      assert.deepEqual(helper.kills, ['SIGTERM']);
    }
    let spawned = false;
    await assert.rejects(approveWithPresence(db, malformedProposal, owner, {
      presence: { command: 'fictional-helper', expectedKey: expectedKeyOf(pair), spawnImpl: () => { spawned = true; } }
    }), { code: 'PRESENCE_PAYLOAD_NOT_WELL_FORMED' });
    assert.equal(spawned, false);
    assert.equal(await snapshotTables(db), before);
  } finally { db.close(); }
});

test('P2: presence and signing budgets are separate; late authorization and insufficient TTL after awaits do not commit', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  try {
    const pair = await registerPair(db);
    const proposal = await proposalFor(db, 'presence.deadlines', 'Fictional valid emoji \u{1f680}');
    const before = await snapshotTables(db);
    for (const scenario of ['late response', 'expired response', 'insufficient TTL after DB await', 'abort after DB await']) {
      const ac = new AbortController();
      const helper = await controlledHelper(pair, { signal: ac.signal });
      const guardedDb = onSecondHeadRead(db, () => {
        if (scenario === 'insufficient TTL after DB await') helper.time.wall++;
        if (scenario === 'abort after DB await') ac.abort();
      });
      const result = approveWithPresence(guardedDb, proposal, owner, { presence: helper.config });
      const code = scenario === 'late response' ? 'PRESENCE_SIGNER_TIMEOUT'
        : scenario === 'abort after DB await' ? 'PRESENCE_SIGNER_CANCELLED' : 'AUTH_EXPIRED';
      const rejected = assert.rejects(result, error => error.code === code && !error.saved);
      const request = await helper.auth;
      if (scenario === 'late response') helper.time.mono = helper.config.presenceTimeoutMs;
      if (scenario === 'expired response') helper.authorizeReply(request, { expires_at_ms: helper.time.wall });
      else if (scenario === 'insufficient TTL after DB await') helper.authorizeReply(request, {
        expires_at_ms: helper.time.wall + helper.config.signTimeoutMs + PRESENCE_COMMIT_MARGIN_MS + 1
      });
      else helper.authorizeReply(request);
      await rejected;
      assert.deepEqual(helper.requests, ['authorize']);
      assert.deepEqual(helper.kills, ['SIGTERM']);
      assert.equal(await snapshotTables(db), before, scenario);
    }

    const helper = await controlledHelper(pair);
    const guardedDb = onSecondHeadRead(db, () => { helper.time.mono = helper.config.presenceTimeoutMs + 1; });
    const result = approveWithPresence(guardedDb, proposal, owner, { presence: helper.config });
    const auth = await helper.auth;
    helper.time.mono = helper.config.presenceTimeoutMs - 1;
    helper.authorizeReply(auth);
    const sign = await helper.sign;
    helper.time.mono += helper.config.signTimeoutMs - 1;
    await helper.signReply(sign);
    assert.equal(await result, 'saved');
    assert.equal((await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'presence.deadlines', 1)).status, 'verified');
  } finally { db.close(); }
});

test('late sign response cannot attach and cancellation cannot reuse a stale helper', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  try {
    const pair = await registerPair(db);
    const proposal = await proposalFor(db);
    const helper = await controlledHelper(pair);
    const result = approveWithPresence(db, proposal, owner, { presence: helper.config });
    const rejected = assert.rejects(result, error => error.code === 'PRESENCE_SIGNER_TIMEOUT' && error.saved?.unsigned);
    helper.authorizeReply(await helper.auth);
    const sign = await helper.sign;
    helper.time.mono += helper.config.signTimeoutMs;
    await helper.signReply(sign);
    await rejected;
    assert.deepEqual(helper.requests, ['authorize', 'sign']);
    assert.deepEqual(helper.kills, ['SIGTERM']);
    const rows = JSON.parse(await snapshotTables(db));
    assert.equal(rows.memory_receipts.length, 1);
    assert.equal(rows.memory_receipt_attestations.length, 0);
    assert.equal((await loadSigningFailures(db, LOCAL_OWNER, 'shared')).receipt.get(rows.memory_receipts[0].request_id), 'PRESENCE_SIGNER_TIMEOUT');

    const cancelled = await controlledHelper(pair);
    const bridge = createPresenceSigner(cancelled.config);
    const sample = sampleProtocol(pair);
    const authPromise = bridge.authorize(sample.P, await sample.D);
    const request = await cancelled.auth;
    await assert.rejects(bridge.authorize(sample.P, await sample.D), { code: 'PRESENCE_SIGNER_PROTOCOL_INVALID' });
    cancelled.authorizeReply(request);
    const authorization = await authPromise;
    const pending = bridge.sign(authorization.authorization_id, '{}', '{}');
    bridge.cancel(); // While sign() is hashing and before it writes to stdin.
    cancelled.authorizeReply(request); // Output from a stale child is ignored.
    await assert.rejects(pending, { code: 'PRESENCE_SIGNER_CANCELLED' });
    await assert.rejects(bridge.sign(authorization.authorization_id, '{}', '{}'), { code: 'PRESENCE_SIGNER_CANCELLED' });
    await bridge.dispose();
    assert.equal(bridge.pid, null);
    assert.deepEqual(cancelled.requests, ['authorize']);
    assert.deepEqual(cancelled.kills, ['SIGTERM']);
  } finally { db.close(); }
});

test('commit exit starts the signing budget before receipt hydration; custom bridges cannot bypass P1', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  try {
    const pair = await registerPair(db);
    const proposal = await proposalFor(db);
    const before = await snapshotTables(db);
    let disposed = 0, signCalls = 0;
    await assert.rejects(approveWithPresence(db, proposal, owner, {
      expectedKey: expectedKeyOf(pair),
      presence: {
        authorize: async (_, digest) => ({ authorization_id: 'a'.repeat(32), digest_prefix: digest.slice(0, 12),
          expires_at_ms: Date.now() + 120_000, key_fingerprint: '0'.repeat(64) }),
        sign: async () => { signCalls++; },
        dispose: async () => { disposed++; }
      }
    }), { code: 'PRESENCE_KEY_MISMATCH' });
    assert.equal(disposed, 1);
    assert.equal(signCalls, 0);
    assert.equal(await snapshotTables(db), before);

    const helper = await controlledHelper(pair);
    const slowReceiptRead = {
      batch: db.batch.bind(db),
      prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.startsWith('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND proposal_id=?')) return statement;
        return { bind(...args) { return { async first() {
          const receipt = await statement.bind(...args).first();
          helper.time.mono += helper.config.signTimeoutMs;
          return receipt;
        } }; } };
      }
    };
    const result = approveWithPresence(slowReceiptRead, proposal, owner, { presence: helper.config });
    const rejected = assert.rejects(result, error => error.code === 'PRESENCE_SIGNER_TIMEOUT' && error.saved?.unsigned);
    helper.authorizeReply(await helper.auth);
    await rejected;
    assert.deepEqual(helper.requests, ['authorize']);
    const rows = JSON.parse(await snapshotTables(db));
    assert.equal(rows.memory_receipts.length, 1);
    assert.equal(rows.memory_receipt_attestations.length, 0);
    assert.equal((await loadSigningFailures(db, LOCAL_OWNER, 'shared')).receipt.get(rows.memory_receipts[0].request_id), 'PRESENCE_SIGNER_TIMEOUT');
  } finally { db.close(); }
});

test('P4: two presence approvals can commit, but a stale chain signature is never attached or retried', async () => {
  const db = await openLocalDb(join(dir, 'memory.db'));
  try {
    const pair = await registerPair(db);
    const a = await controlledHelper(pair), b = await controlledHelper(pair);
    const pa = await proposalFor(db, 'presence.concurrent-a'), pb = await proposalFor(db, 'presence.concurrent-b');
    const first = approveWithPresence(db, pa, owner, { presence: a.config });
    a.authorizeReply(await a.auth);
    const sa = await a.sign;
    const second = approveWithPresence(db, pb, owner, { presence: b.config });
    const rejected = assert.rejects(second, error => error.code === 'PRESENCE_SIGNER_CONFLICT' && error.saved?.unsigned);
    b.authorizeReply(await b.auth);
    const sb = await b.sign;
    assert.equal(JSON.parse(sa.envelope).seq, JSON.parse(sb.envelope).seq);
    await a.signReply(sa);
    assert.equal(await first, 'saved');
    await b.signReply(sb);
    await rejected;
    const rows = JSON.parse(await snapshotTables(db));
    assert.equal(rows.memory_receipts.length, 2);
    assert.equal(rows.memory_receipt_attestations.length, 1);
    assert.equal(rows.memory_chain_links.length, 1);
    assert.equal((await verifyFactAttestation(db, LOCAL_OWNER, 'shared', 'presence.concurrent-a', 1)).status, 'verified');
    const loser = rows.memory_receipts.find(receipt => receipt.proposal_id === pb.id);
    assert.equal((await loadSigningFailures(db, LOCAL_OWNER, 'shared')).receipt.get(loser.request_id), 'PRESENCE_SIGNER_CONFLICT');
    assert.deepEqual(a.requests, ['authorize', 'sign']);
    assert.deepEqual(b.requests, ['authorize', 'sign']);
  } finally { db.close(); }
});

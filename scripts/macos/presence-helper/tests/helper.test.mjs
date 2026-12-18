import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCAL_OWNER, openLocalDb } from '../../../../local/db.mjs';
import { approveWithPresence, PRESENCE_MAX_FRAME_BYTES, PRESENCE_SIGNER_FORMAT as format } from '../../../../local/presence-signer.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../../../local/runtime.mjs';
import {
  canonicalReceiptInput, canonicalSignaturePayload, generateOwnerKeyPair, publicKeyFingerprint, publicKeyId,
  receiptEnvelope, registerOwnerKey, verifyCollectionChain, verifyEnvelope
} from '../../../../src/memory/attestation.mjs';
import { hash, inspectProposal, proposeFact } from '../../../../src/memory/ledger.mjs';

const here = path => fileURLToPath(new URL(path, import.meta.url));
const args = ['--key-name', 'fictional-presence'];
const failure = code => ({ format, ok: false, code });
const line = obj => JSON.stringify({ format, ...obj }) + '\n';

const demoKey = createECDH('prime256v1');
demoKey.setPrivateKey(Buffer.concat([Buffer.alloc(31), Buffer.of(1)]));
const point = demoKey.getPublicKey();
const publicJwk = { crv: 'P-256', kty: 'EC', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') };
const keyId = await publicKeyId(publicJwk);
const proposal = JSON.stringify({ owner_id: 'owner-fixture', collection: 'shared', request_id: 'request-fixture',
  fact_id: 'fact-fixture', operation: 'put', expected_version: 0, content: 'Fictional café 📚' });
const digest = await hash(proposal);
const authorize = line({ op: 'authorize', proposal_payload: proposal, proposal_digest: digest });
const previous = '0'.repeat(64);
const receipt = { owner_id: 'owner-fixture', collection_id: 'shared', request_id: 'request-fixture', digest,
  proposal_id: 'proposal-fixture', approval_id: 'approval-fixture', fact_id: 'fact-fixture', operation: 'put',
  version: 1, actor: 'fictional', committed_at_ms: 1767225600000 };
const receiptInput = canonicalReceiptInput(receipt, previous);
const envelope = receiptEnvelope({ chain_hash: await hash(receiptInput), prev_hash: previous, seq: 1, key_id: keyId,
  alg: 'ES256', signed_at_ms: 1767225601000 }, receipt);
const envelopeInput = canonicalSignaturePayload(envelope);
const sign = (id, fields = {}) => line({ op: 'sign', authorization_id: id, receipt_input: receiptInput, envelope: envelopeInput, ...fields });

test('lot H: Swift executable transport and JS bridge (software fixture only)', { skip: process.platform !== 'darwin' }, async (t) => {
  const temp = realpathSync(tmpdir());
  const root = realpathSync(here('../../../../'));
  assert.ok(temp !== root && !temp.startsWith(root + sep), 'TMPDIR must be outside the repository');
  const dir = mkdtempSync(join(temp, 'presence-helper-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fictional-presence-helper');
  // No binary override: the test never runs a production helper, even if one has been built.
  execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '5', '-target',
    `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos13.0`,
    '-module-cache-path', join(dir, 'module-cache'), here('main.swift'), here('../PresenceHelperCLI.swift'),
    here('../../app/StudioKeychainSigner.swift'), '-o', bin], { timeout: 90_000, stdio: 'inherit' });

  function run(input, argv = args) {
    const r = spawnSync(bin, argv, { input, encoding: 'utf8', timeout: 2500 });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    assert.equal(r.stderr, '');
    return r;
  }
  async function session(check) {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {}); // Closure can race intentionally pipelined input.
    const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
    const read = async () => {
      const { value, done } = await frames.next();
      assert.equal(done, false, 'expected a response while stdin is still open');
      return JSON.parse(value);
    };
    try {
      await check(child.stdin, read);
      assert.deepEqual(await closed, [0, null], 'helper exits without waiting for stdin EOF');
      assert.equal((await frames.next()).done, true, 'no unsolicited or trailing responses');
      assert.equal(stderr, '');
    } finally {
      child.kill();
      await closed;
      clearTimeout(timer);
    }
  }

  await t.test('startup allows exactly one bounded ASCII name, no bypass flags', () => {
    for (const bad of [[], ['--mock'], ['fictional-presence'], [...args, '--mock'],
      ...['', '-flag', 'a/b', 'a.b', 'a b', 'é', 'a\nb', 'a'.repeat(65)].map(name => ['--key-name', name])]) {
      const r = run(authorize, bad);
      assert.equal(r.status, 64, JSON.stringify(bad));
      assert.equal(r.stdout, '');
    }
    assert.equal(run('', ['--key-name', 'A' + '_'.repeat(63)]).status, 0);
  });

  await t.test('malformed transport, schema and phase failures have one stable response', () => {
    for (const bad of [
      '\n', authorize.slice(0, -1), '\ufeff' + authorize,
      Buffer.concat([Buffer.of(0xff), Buffer.from(authorize)]),
      authorize.replace('"op":', '"\\u006fp":"authorize","op":'),
      authorize.replace('"op":', '"key_name":"other","op":'),
      sign('a'.repeat(32)),
    ]) {
      const r = run(bad);
      assert.equal(r.status, 0);
      assert.deepEqual(JSON.parse(r.stdout), failure('INVALID_REQUEST'));
    }
    const rejected = run(line({ op: 'authorize', proposal_payload: proposal, proposal_digest: '0'.repeat(64) }) + authorize);
    assert.deepEqual(JSON.parse(rejected.stdout), failure('DIGEST_MISMATCH'), 'authorize cannot be retried');
    assert.equal(run('').stdout, '');
  });

  await t.test('frame boundary enforced without waiting for newline/EOF', async () => {
    await session(async (stdin, read) => {
      stdin.write(Buffer.alloc(PRESENCE_MAX_FRAME_BYTES + 1, 0x20));
      assert.deepEqual(await read(), failure('INPUT_TOO_LARGE'));
    });
    const padding = ' '.repeat(PRESENCE_MAX_FRAME_BYTES - Buffer.byteLength(authorize) + 1);
    const r = run(padding + authorize);
    assert.equal(JSON.parse(r.stdout).ok, true, 'exactly 256 KiB accepted, excluding LF');
  });

  await t.test('one authorization, one verified response to sign, no third frame', async () => {
    await session(async (stdin, read) => {
      const request = Buffer.from(authorize);
      const split = request.indexOf(Buffer.from('📚')) + 1;
      stdin.write(request.subarray(0, split));
      stdin.write(request.subarray(split));
      const auth = await read();
      assert.equal(auth.ok, true);
      assert.equal(auth.digest_prefix, digest.slice(0, 12));
      assert.equal(auth.key_fingerprint, await publicKeyFingerprint(publicJwk));
      assert.match(auth.authorization_id, /^[0-9a-f]{32}$/);
      assert.ok(Number.isSafeInteger(auth.expires_at_ms) && auth.expires_at_ms > Date.now());
      const frame = sign(auth.authorization_id);
      stdin.write(frame + frame);
      const signed = await read();
      assert.equal(signed.ok, true);
      assert.equal(signed.signature_digest, await hash(envelopeInput));
      assert.equal(await verifyEnvelope(publicJwk, envelope, signed.signature), true);
    });
  });

  await t.test('repeat authorize and invalid or tampered sign are terminal', async () => {
    for (const [bad, code] of [
      [() => authorize, 'INVALID_REQUEST'],
      [id => sign(id, { key_name: 'other' }), 'INVALID_REQUEST'],
      [id => sign(id, { envelope: envelopeInput.replace(envelope.chain_hash, '0'.repeat(64)) }), 'CHAIN_HASH_MISMATCH'],
    ]) {
      await session(async (stdin, read) => {
        stdin.write(authorize);
        const auth = await read();
        assert.equal(auth.ok, true);
        stdin.write(bad(auth.authorization_id) + sign(auth.authorization_id));
        assert.deepEqual(await read(), failure(code));
      });
    }
  });

  await t.test('production JS bridge verifies Swift attachment and rejects wrong key before commit', async () => {
    const owner = ownerPrincipal({ collections: ['shared'] });
    const assistant = assistantPrincipal({ client: 'fictional-helper', collections: ['shared'] });
    const other = await generateOwnerKeyPair();
    const db = await openLocalDb(join(dir, 'fixture.db'));
    const spawned = [];
    try {
      for (const [factId, expectedId, jwk] of [
        ['fictional.verified', keyId, publicJwk], ['fictional.mismatch', other.key_id, other.public_jwk]
      ]) {
        const expectedKey = { key_id: expectedId, public_jwk: jwk };
        await registerOwnerKey(db, owner, { ...expectedKey, label: factId });
        const p = await proposeFact(db, assistant, { collection: 'shared', fact_id: factId, operation: 'put',
          expected_version: 0, content: 'Fictional: the café opens at 7.', source: 'test',
          observed_at: '2026-01-01', valid_from: '2026-01-01' });
        const presence = { command: bin, args, expectedKey, spawnImpl: (...inputs) => {
          const child = spawn(...inputs);
          spawned.push(once(child, 'close'));
          return child;
        }};
        const approve = () => approveWithPresence(db, { id: p.proposal_id, collection: 'shared', digest: p.digest }, owner, { presence });
        if (expectedId === keyId) {
          assert.equal(await approve(), 'saved');
        } else {
          const pending = () => inspectProposal(db, owner, { collection: 'shared', proposal_id: p.proposal_id });
          const snapshot = await pending();
          await assert.rejects(approve, { code: 'PRESENCE_KEY_MISMATCH' });
          assert.deepEqual(await pending(), snapshot);
        }
      }
      for (const table of ['memory_approvals', 'memory_receipts', 'memory_versions', 'memory_receipt_attestations']) {
        assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 1, table);
      }
      assert.equal((await verifyCollectionChain(db, LOCAL_OWNER, 'shared')).status, 'verified');
      assert.equal(spawned.length, 2, 'one helper process per proposal');
      await Promise.all(spawned);
    } finally {
      db.close();
    }
  });
});

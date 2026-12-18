import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { serveStdio } from '../../local/stdio.mjs';
import { attachReceiptAttestation, generateOwnerKeyPair, registerOwnerKey } from '../../src/memory/attestation.mjs';
import { approveProposal, commitProposal, proposeFact } from '../../src/memory/ledger.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const collection = 'shared', ownerId = 'local-owner', factId = 'fiction.startup';
const content = 'Fictional startup anchor fixture.';
const writer = assistantPrincipal(), owner = ownerPrincipal();
const sha = text => createHash('sha256').update(text).digest('hex');
const confirmPresence = ({ payload, digest }) => {
  assert.equal(sha(payload), digest);
  return { confirmed: true, digest };
};

function runServe(fixture, args, { message } = {}) {
  const env = { ...process.env, SHARED_MEMORY_HOME: fixture.root, SHARED_MEMORY_KEYS_DIR: join(fixture.root, 'unused-keys') };
  delete env.SHARED_MEMORY_ATTESTATION;
  return spawnSync(process.execPath, [CLI, '--db', fixture.dbPath, '--keys-dir', fixture.keysDir, 'serve', ...args], {
    env, encoding: 'utf8', timeout: 8000,
    input: message ? `${JSON.stringify({ jsonrpc: '2.0', id: 1, ...message })}\n` : ''
  });
}

const getMessage = () => ({ method: 'tools/call', params: { name: 'get_fact', arguments: { collection, id: factId } } });
const initializeMessage = () => ({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fiction', version: '1' } } });

function parseJsonRpcOnly(stdout) {
  const lines = stdout.trim().split('\n').filter(Boolean);
  assert.ok(lines.length > 0, `expected JSON-RPC on stdout, got ${JSON.stringify(stdout)}`);
  return lines.map(line => {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    return message;
  });
}

function assertNoTrustedAnchored(fact) {
  const trust = fact?.trust;
  if (trust === undefined) return;
  assert.ok(trust.trusted_anchored === undefined || trust.trusted_anchored === false,
    `trusted_anchored must be absent or false, got ${JSON.stringify(trust.trusted_anchored)}`);
}

async function fixture(t, { anchor = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'memory-anchor-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), keysDir = join(root, 'keys');
  mkdirSync(dataDir, { mode: 0o700 });
  mkdirSync(keysDir, { mode: 0o700 });
  const dbPath = join(dataDir, 'memory.db');
  const binding = await openAnchorRuntime({ dbPath, keysDir, createDatabase: true });
  t.after(() => { if (binding.db.raw.isOpen) binding.db.close(); });
  const { db } = binding;
  const key = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: key.key_id, public_jwk: key.public_jwk, label: 'fictional startup signer' });
  const proposal = await proposeFact(db, writer, {
    collection, operation: 'put', fact_id: factId, expected_version: 0, observed_at: '2020-01-01',
    content, source: 'fictional test'
  });
  await approveProposal(db, owner, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
  await commitProposal(db, writer, { collection, proposal_id: proposal.proposal_id }, 'put');
  await attachReceiptAttestation(db, {
    owner_id: ownerId, collection_id: collection, request_id: proposal.command.request_id,
    key_id: key.key_id, private_jwk: key.private_jwk
  });
  if (anchor) {
    const { crv, kty, x, y } = key.public_jwk;
    await binding.anchorKey({
      ownerId, keyId: key.key_id, expectedFingerprint: sha(JSON.stringify({ crv, kty, x, y })), confirmPresence
    });
  }
  return { root, dataDir, dbPath, keysDir, key };
}

test('775 ancestor + explicit off starts without anchors, warns only on stderr, and never reports trusted_anchored', async t => {
  const f = await fixture(t);
  chmodSync(f.dataDir, 0o775);
  const result = runServe(f, ['--attestation', 'off'], { message: getMessage() });
  assert.equal(result.status, 0, result.stderr);
  const [packet] = parseJsonRpcOnly(result.stdout);
  const fact = packet.result.structuredContent;
  assert.equal(fact.content, content);
  assertNoTrustedAnchored(fact);
  assert.doesNotMatch(result.stdout, /warning|trust anchors/);
  assert.match(result.stderr, /warning: local trust anchors not used/);
  assert.ok(result.stderr.includes(f.dataDir), result.stderr);
  assert.match(result.stderr, /group\/world writable|sticky|expected 0755 or 0700/);
  assert.match(result.stderr, /current mode 0775/);
  assert.match(result.stderr, /attestation mode: off \(--attestation\)/);
});

test('775 ancestor + default off without keys starts without anchors and warns naming the path', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'memory-anchor-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), keysDir = join(root, 'keys');
  mkdirSync(dataDir, { mode: 0o700 });
  mkdirSync(keysDir, { mode: 0o700 });
  const f = { root, dataDir, keysDir, dbPath: join(dataDir, 'memory.db') };
  // Leave the database absent so default mode is resolved by opening it normally after anchor refusal.
  chmodSync(dataDir, 0o775);
  const result = runServe(f, [], { message: initializeMessage() });
  assert.equal(result.status, 0, result.stderr);
  parseJsonRpcOnly(result.stdout);
  assert.match(result.stderr, /warning: local trust anchors not used/);
  assert.ok(result.stderr.includes(f.dataDir), result.stderr);
  assert.match(result.stderr, /attestation mode: off \(default; no keys or attestations yet\)/);
});

test('775 ancestor + advisory (explicit and default) fails closed naming path and requirement', async t => {
  for (const args of [['--attestation', 'advisory'], []]) {
    const f = await fixture(t);
    chmodSync(f.dataDir, 0o775);
    const result = runServe(f, args, { message: getMessage() });
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /ANCHOR_INSECURE_PATH/);
    assert.ok(result.stderr.includes(f.dataDir), result.stderr);
    assert.match(result.stderr, /group\/world writable|sticky|expected 0755 or 0700/);
  }
});

test('keysDir 0755 + off starts without anchors and warns naming keysDir and 0700', async t => {
  const f = await fixture(t);
  chmodSync(f.keysDir, 0o755);
  const result = runServe(f, ['--attestation', 'off'], { message: getMessage() });
  assert.equal(result.status, 0, result.stderr);
  const [packet] = parseJsonRpcOnly(result.stdout);
  assert.equal(packet.result.structuredContent.content, content);
  assertNoTrustedAnchored(packet.result.structuredContent);
  assert.match(result.stderr, /warning: local trust anchors not used/);
  assert.ok(result.stderr.includes(f.keysDir), result.stderr);
  assert.match(result.stderr, /mode 0700/);
  assert.match(result.stderr, /current mode 0755/);
});

test('--no-anchors + advisory with unsafe path starts without anchors and warns', async t => {
  const f = await fixture(t);
  chmodSync(f.dataDir, 0o775);
  const result = runServe(f, ['--attestation', 'advisory', '--no-anchors'], { message: getMessage() });
  assert.equal(result.status, 0, result.stderr);
  const [packet] = parseJsonRpcOnly(result.stdout);
  assert.equal(packet.result.structuredContent.content, content);
  assertNoTrustedAnchored(packet.result.structuredContent);
  assert.match(result.stderr, /warning: local trust anchors disabled by --no-anchors/);
  assert.match(result.stderr, /attestation mode: advisory \(--attestation\)/);
});

test('safe paths keep anchors active exactly as before', async t => {
  const f = await fixture(t, { anchor: true });
  const result = runServe(f, ['--strict'], { message: getMessage() });
  assert.equal(result.status, 0, result.stderr);
  const [packet] = parseJsonRpcOnly(result.stdout);
  const fact = packet.result.structuredContent;
  assert.equal(fact.content, content);
  assert.equal(fact.trust.anchored, true);
  assert.equal(fact.trust.signature.anchored, true);
  assert.equal(fact.trust.anchor_status, 'matched');
  assert.equal(fact.trust.trusted_anchored, fact.trust.trusted === true && fact.trust.anchored === true);
  assert.doesNotMatch(result.stderr, /warning: local trust anchors/);
});

test('platform without geteuid: off and --no-anchors start with warning; advisory refuses', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'memory-anchor-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'memory.db'), keysDir = join(root, 'keys');
  mkdirSync(keysDir, { mode: 0o700 });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'geteuid');
  const input = () => Readable.from(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n']);
  const output = lines => ({ write(chunk) { lines.push(String(chunk)); return true; } });
  const run = async options => {
    const lines = [], logs = [];
    await serveStdio({ databasePath: dbPath, keysDir, input: input(), output: output(lines), log: (...args) => logs.push(args.join(' ')), ...options });
    return { lines: parseJsonRpcOnly(lines.join('')), stderr: logs.join('\n') };
  };
  Object.defineProperty(process, 'geteuid', { value: undefined, configurable: true, writable: true });
  try {
    const off = await run({ attestationMode: 'off' });
    assert.ok(off.lines[0].result.tools.some(tool => tool.name === 'get_fact'));
    assert.match(off.stderr, /warning: local trust anchors not used/);
    assert.match(off.stderr, /not supported on this platform/);
    assert.match(off.stderr, /attestation mode is off/);

    const logs = [];
    await assert.rejects(serveStdio({ databasePath: dbPath, keysDir, attestationMode: 'advisory', input: input(),
      output: output([]), log: (...args) => logs.push(args.join(' ')) }), error => error.code === 'ANCHOR_PLATFORM_UNSUPPORTED');
    assert.match(logs.join('\n'), /local trust anchors refused \(ANCHOR_PLATFORM_UNSUPPORTED\)/);

    const noAnchors = await run({ attestationMode: 'advisory', noAnchors: true });
    assert.ok(noAnchors.lines[0].result.tools.some(tool => tool.name === 'get_fact'));
    assert.match(noAnchors.stderr, /warning: local trust anchors disabled by --no-anchors/);
  } finally {
    Object.defineProperty(process, 'geteuid', descriptor);
  }
});

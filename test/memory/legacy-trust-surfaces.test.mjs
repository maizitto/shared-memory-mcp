import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { assistantPrincipal, createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import { attachReceiptAttestation, generateOwnerKeyPair, registerOwnerKey, revokeOwnerKey,
  verifyCollectionChain } from '../../src/memory/attestation.mjs';
import { approveProposal, commitProposal, proposeFact } from '../../src/memory/ledger.mjs';
import { studio } from './studio-testkit.mjs';

const collection = 'shared';
const owner = ownerPrincipal();
const writer = assistantPrincipal();
const ownerId = owner.owner_id;
const topic = 'observatory';
const witness = { id: 'r9.reference', content: 'Fictional reference for the telescope.' };
const active = { id: 'r9.active', content: 'The observatory uses cedar shutters.' };
const pinned = { id: 'r9.pinned', content: 'The observatory archives violet charts.', promptTopic: 'violet' };
const unpinned = { id: 'r9.unpinned', content: 'The observatory houses a brass clock.', promptTopic: 'brass' };
const atCutoff = { id: 'r9.cutoff', content: 'The observatory stores copper lenses.' };
const pastCutoff = { id: 'r9.past', content: 'The observatory tracks silver comets.' };
const legacyFacts = [pinned, unpinned];

async function setup(t, attestationMode) {
  const s = await studio({ pages: [inspector, overview], collections: [collection], attestationMode });
  t.after(s.cleanup);
  return s;
}

async function key(db) {
  const pair = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional R9' });
  return pair;
}

async function put(db, fact, signer) {
  const proposal = await proposeFact(db, writer, {
    collection, operation: 'put', fact_id: fact.id, expected_version: 0,
    observed_at: '2020-01-01', content: fact.content, source: 'fictional R9',
    ...(fact !== witness && { witnesses: [{ kind: 'fact_version', fact_id: witness.id, version: 1 }] })
  });
  await approveProposal(db, owner, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
  await commitProposal(db, writer, { collection, proposal_id: proposal.proposal_id }, 'put');
  return attachReceiptAttestation(db, { owner_id: ownerId, collection_id: collection,
    request_id: proposal.command.request_id, key_id: signer.key_id, private_jwk: signer.private_jwk });
}

async function seedLegacy(db) {
  const activeKey = await key(db);
  await put(db, witness, activeKey);
  await put(db, active, activeKey);
  return Promise.all(legacyFacts.map(fact => key(db).then(signer => ({ fact, signer }))));
}

function revokeLegacy(db, signer, signature) {
  // Recreate an old SQLite revocation row, with no sequence marker or cutoff.
  const { changes } = db.raw.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=? WHERE owner_id=? AND key_id=?')
    .run(signature.signed_at_ms + 1, ownerId, signer.key_id);
  assert.equal(changes, 1);
}

async function pin(binding, signer) {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const { crv, kty, x, y } = signer.public_jwk;
  await binding.anchorKey({
    ownerId, keyId: signer.key_id, expectedFingerprint: sha(JSON.stringify({ crv, kty, x, y })),
    confirmPresence({ payload, digest }) {
      assert.equal(sha(payload), digest);
      return { confirmed: true, digest };
    }
  });
}

function runtime(db, attestationMode, anchorVerifier) {
  const ctx = createLocalContext(db, { attestationMode, anchorVerifier });
  let id = 0;
  const rpc = async (method, params) => JSON.parse(await handleLine(
    JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), ctx, { recordUsage: false }));
  const call = (name, args) => rpc('tools/call', { name, arguments: { collection, ...args } });
  return {
    call,
    get: fact => call('get_fact', { id: fact.id }),
    resource: fact => rpc('resources/read', { uri: `memory://${collection}${fact ? '/' + fact.id : ''}` }),
    prompt: promptTopic => rpc('prompts/get', { name: 'memory-context', arguments: { collection, topic: promptTopic, budget: '2000' } })
  };
}

function visible(output, fact, surface) {
  assert.ok(output.includes(fact.id), `${surface}: missing ${fact.id}`);
  assert.ok(output.includes(fact.content), `${surface}: missing content for ${fact.id}`);
}

function hidden(output, fact, surface) {
  assert.ok(!output.includes(fact.id), `${surface}: leaked ${fact.id}`);
  assert.ok(!output.includes(fact.content), `${surface}: leaked content for ${fact.id}`);
}

function refused(packet, fact, surface) {
  assert.equal(packet.error?.data?.error ?? (packet.result?.isError && packet.result.structuredContent.error),
    'TAMPERED_RECORD', surface);
  hidden(JSON.stringify(packet), fact, surface);
  return packet.error?.data ?? packet.result.structuredContent;
}

test('legacy time: a matching local pin and valid evidence do not restore MCP trust', async t => {
  const s = await setup(t, 'strict');
  const keysDir = join(s.dir, 'keys');
  await mkdir(keysDir, { mode: 0o700 });
  const binding = await openAnchorRuntime({ dbPath: s.db.path, keysDir });
  try {
    const { db, anchorVerifier } = binding;
    const advisory = runtime(db, 'advisory', anchorVerifier);
    const strict = runtime(db, 'strict', anchorVerifier);
    for (const { fact, signer } of await seedLegacy(db)) {
      const signature = await put(db, fact, signer);
      const hasPin = fact === pinned;
      if (hasPin) await pin(binding, signer);
      const before = (await strict.get(fact)).result.structuredContent;
      assert.equal(before.attestation.status, 'verified');
      assert.equal(before.trust.trusted, true);
      assert.equal(before.trust.trusted_anchored, hasPin);

      revokeLegacy(db, signer, signature);
      const after = (await advisory.get(fact)).result.structuredContent;
      assert.equal(after.content, fact.content);
      assert.equal(after.attestation.status, 'verified');
      assert.equal(after.attestation.current_key_trusted, false);
      assert.equal(after.attestation.key_trust_reason, 'LEGACY_TIME_REVOKED');
      assert.equal(after.trust.signature.status, 'verified');
      assert.equal(after.trust.signature.current_key_trusted, false);
      assert.equal(after.trust.signature.key_trust_reason, 'LEGACY_TIME_REVOKED');
      assert.equal(after.trust.evidence.status, 'checked');
      assert.equal(after.trust.evidence.drifted, false);
      assert.equal(after.trust.anchor_status, hasPin ? 'matched' : 'absent');
      assert.equal(after.trust.anchored, hasPin);
      assert.equal(after.trust.trusted, false);
      assert.equal(after.trust.trusted_anchored, false);

      for (const [surface, packet] of [['get', await strict.get(fact)], ['JSON resource', await strict.resource(fact)]]) {
        assert.equal(refused(packet, fact, surface).reason, 'LEGACY_TIME_REVOKED');
      }
    }
    const history = await verifyCollectionChain(db, ownerId, collection);
    assert.equal(history.status, 'verified');
    assert.equal(history.verified_count, 4);
    assert.equal((await strict.get(active)).result.structuredContent.trust.trusted, true);
    visible(JSON.stringify((await strict.resource(active)).result), active, 'JSON resource');
    for (const [name, args] of [['list_facts', {}], ['search_facts', { query: topic, mode: 'lexical' }]]) {
      const packet = await strict.call(name, args);
      assert.equal(packet.result.isError, false, name);
      assert.equal(packet.result.structuredContent.tampered_blocked_count, 2, name);
      visible(JSON.stringify(packet), active, name);
      for (const fact of legacyFacts) hidden(JSON.stringify(packet), fact, name);
    }
    const grouped = (await strict.resource()).result.contents[0].text;
    assert.match(grouped, /2 fact\(s\) blocked and withheld/);
    visible(grouped, active, 'Markdown resource');
    const prompt = await strict.prompt(topic);
    for (const fact of legacyFacts) {
      hidden(grouped, fact, 'Markdown resource');
      assert.equal(refused(prompt, fact, 'mixed prompt').reason, 'LEGACY_TIME_REVOKED');
      const single = await strict.prompt(fact.promptTopic);
      assert.equal(refused(single, fact, 'single-match prompt').reason, 'LEGACY_TIME_REVOKED');
    }
    visible(JSON.stringify((await strict.prompt('cedar')).result), active, 'active-only prompt');
  } finally { binding.db.close(); }
});

for (const mode of ['advisory', 'strict']) {
  test(`legacy time: Studio ${mode} ${mode === 'strict' ? 'Inspector and Overview' : 'Inspector'}`, async t => {
    const s = await setup(t, mode);
    for (const { fact, signer } of await seedLegacy(s.db)) {
      revokeLegacy(s.db, signer, await put(s.db, fact, signer));
    }
    const inspected = await s.post('/inspector', { collection, q: topic, mode: 'lexical', budget: '2000' });
    assert.equal(inspected.status, 200);
    const html = await inspected.text();
    visible(html, active, 'Inspector');
    if (mode === 'advisory') {
      for (const fact of legacyFacts) visible(html, fact, 'Inspector advisory');
      const reasons = html.match(/Current key trust<\/dt><dd><span class="pill danger">not trusted<\/span> \(<span class="mono">LEGACY_TIME_REVOKED<\/span>\)/g);
      assert.equal(reasons?.length, legacyFacts.length);
    } else {
      assert.match(html, /2 candidate\(s\) withheld in strict mode/);
      assert.match(html, /Context withheld in strict mode/);
      assert.doesNotMatch(html, /id="inspector-context"/);
      for (const fact of legacyFacts) hidden(html, fact, 'Inspector strict');
      const dashboard = await s.get('/');
      assert.equal(dashboard.status, 200);
      const recent = await dashboard.text();
      assert.match(recent, /2 eligible current fact\(s\) were withheld/);
      visible(recent, active, 'Overview');
      for (const fact of legacyFacts) hidden(recent, fact, 'Overview strict');
    }
  });
}

test('sequence revocation: genuine receipts at the captured cutoff pass, later sequence does not', async t => {
  const s = await setup(t, 'strict');
  const { db } = s;
  await put(db, witness, await key(db));
  const signer = await key(db);
  const cutoff = await put(db, atCutoff, signer);
  const later = await put(db, pastCutoff, signer);
  assert.equal(later.seq, cutoff.seq + 1);
  await revokeOwnerKey(db, owner, { key_id: signer.key_id });
  // Model a replica retaining the earlier cutoff while holding both genuine receipts.
  const { changes } = db.raw.prepare(`UPDATE memory_attestation_revocation_thresholds SET cutoff_seq=?, cutoff_hash=?
    WHERE owner_id=? AND key_id=? AND collection_id=?`).run(cutoff.seq, cutoff.chain_hash, ownerId, signer.key_id, collection);
  assert.equal(changes, 1);
  const strict = runtime(db, 'strict');
  const accepted = (await strict.get(atCutoff)).result.structuredContent;
  assert.equal(accepted.attestation.status, 'verified');
  assert.equal(accepted.trust.trusted, true);
  assert.equal(refused(await strict.get(pastCutoff), pastCutoff, 'over-cutoff get').reason, 'KEY_REVOKED');

  const response = await s.get('/');
  assert.equal(response.status, 200);
  const html = await response.text();
  visible(html, atCutoff, 'Overview at cutoff');
  hidden(html, pastCutoff, 'Overview over cutoff');
});

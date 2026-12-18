import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { assistantPrincipal, createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { attachPurgeAttestation, attachReceiptAttestation, generateOwnerKeyPair, registerOwnerKey, revokeOwnerKey } from '../../src/memory/attestation.mjs';
import { approveAndWrite, proposeFact } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { projectReadFacts } from '../../src/memory/trust.mjs';

const collection = 'shared', writer = assistantPrincipal(), owner = ownerPrincipal();
const id = n => `relay.${String(n).padStart(3, '0')}`;
const now = '2020-01-01';

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-advisory-test-'));
  const dbPath = join(dir, 'memory.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, anchorVerifier } = await openAnchorRuntime({ dbPath, keysDir: join(dir, 'keys'), createDatabase: true });
  t.after(() => db.close());
  const { key_id, public_jwk, private_jwk } = await generateOwnerKeyPair();
  await registerOwnerKey(db, owner, { key_id, public_jwk, label: 'fictional test signer' });
  async function put(fact_id, extra = {}, sign = true) {
    const p = await proposeFact(db, writer, {
      collection, fact_id, operation: 'put', expected_version: 0, content: 'Fictional observatory relay inspection.',
      source: 'fictional fixture', observed_at: now, ...extra
    });
    const saved = await approveAndWrite(db, owner, { collection, items: [{ proposal_id: p.proposal_id, expected_digest: p.digest }] });
    assert.deepEqual(saved.written, [p.proposal_id]);
    if (sign) await attachReceiptAttestation(db, { owner_id: owner.owner_id, collection_id: collection, request_id: p.command.request_id, key_id, private_jwk });
  }
  const call = async (mode, name, args) => JSON.parse(await handleLine(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { collection, ...args } }
  }), createLocalContext(db, { attestationMode: mode, anchorVerifier })));
  const purge = async fact_id => {
    await purgeFact(db, owner, { collection, fact_id });
    await attachPurgeAttestation(db, { owner_id: owner.owner_id, collection_id: collection, fact_id, key_id, private_jwk });
  };
  return { db, dbPath, call, put, purge, key_id };
}

function data(packet) {
  assert.ifError(packet.error);
  assert.equal(packet.result.isError, false);
  return packet.result.structuredContent;
}

test('A6: bounded SQL and native signature checks for actual file-bound list and lexical search', async t => {
  const { db, put, call } = await setup(t);
  for (let n = 0; n < 65; n++) await put(id(n));
  await put('at.expired', { expires_at: '2021-01-01' });
  await put('at.future', { valid_from: '2999-01-01' });
  const prepare = db.raw.prepare.bind(db.raw);
  let queries = 0, trustRows = null, pageRows = null;
  db.raw.prepare = sql => {
    queries++;
    const stmt = prepare(sql), all = stmt.all.bind(stmt);
    stmt.all = (...args) => {
      const rows = all(...args);
      if (sql.includes('displayed AS MATERIALIZED')) trustRows = rows.length;
      if (sql.includes('ORDER BY f.id LIMIT ?')) pageRows = rows.length;
      return rows;
    };
    return stmt;
  };
  const subtle = crypto.subtle, nativeVerify = subtle.verify;
  let verifies = 0;
  subtle.verify = async function (...args) {
    const ok = await Reflect.apply(nativeVerify, this, args);
    assert.equal(ok, true);
    verifies++;
    return ok;
  };
  try {
    for (const [mode, name, args, returned, max] of [
      ['off', 'list_facts', { limit: 50 }, 50, 3],
      ['advisory', 'list_facts', { limit: 2 }, 2, 14],
      ['advisory', 'list_facts', { limit: 50 }, 50, 14],
      ['advisory', 'search_facts', { query: 'relay inspection', limit: 10, mode: 'lexical' }, 10, 25]
    ]) {
      queries = verifies = 0;
      trustRows = pageRows = null;
      const out = data(await call(mode, name, args));
      const facts = out.facts ?? out.candidates;
      assert.deepEqual(facts.map(f => f.id), Array.from({ length: returned }, (_, n) => id(n)));
      assert.ok(queries <= max, `${name}/${mode}: ${queries} statements`);
      assert.equal(trustRows, returned);
      if (out.facts) {
        assert.equal(out.has_more, true);
        assert.equal(pageRows, returned + 1);
      }
      assert.equal(verifies, mode === 'off' ? 0 : returned);
      assert.ok(facts.every(f => f.trust.signature.status === (mode === 'off' ? 'not_checked' : 'verified')));
    }
  } finally { delete db.raw.prepare; delete subtle.verify; }
});

test('A6: sparse projection matches full projection for off-page inbound edges, witnesses, expiry and grants', async t => {
  const { db, put, call } = await setup(t);
  await put('relay.a', { links: [{ type: 'depends_on', target_id: 'relay.c' }], witnesses: [
    { kind: 'fact_version', fact_id: 'relay.c', version: 1 },
    { kind: 'fact_version', collection: 'private', fact_id: 'relay.hidden', version: 1 }
  ] });
  await put('relay.b', { links: [{ type: 'supersedes', target_id: 'relay.a' }] });
  // The verifier and projection must agree on duplicate members even if the
  // raw storage is edited without changing the JS canonical payload digest.
  db.raw.exec(`UPDATE memory_versions SET payload_json=replace(payload_json,'"links":[','"links":[],"links":[') WHERE fact_id='relay.b'`);
  await put('relay.c');
  await put('relay.expired', { expires_at: '2021-01-01', links: [{ type: 'contradicts', target_id: 'relay.a' }] });
  const off = data(await call('off', 'list_facts', { limit: 1 })).facts;
  const full = await projectReadFacts(db, owner.owner_id, collection, off);
  assert.deepEqual(off, full);
  assert.equal(off[0].status, 'contested');
  assert.match(JSON.stringify(off[0].trust), /relay\.b/);
  assert.doesNotMatch(JSON.stringify(off[0].trust), /relay\.(expired|hidden)/);
  assert.equal(off[0].trust.evidence.checked_witnesses, 1);
  const reverse = data(await call('advisory', 'search_facts', { mode: 'exact', query: 'relay.b' })).candidates;
  assert.equal(reverse[0].status, 'contested');
  assert.equal(reverse[0].attestation.status, 'verified');
  assert.match(JSON.stringify(reverse[0].trust), /relay\.a/);
  const forbidden = await call('advisory', 'list_facts', { collection: 'private' });
  assert.equal(forbidden.result.structuredContent.error, 'FORBIDDEN');
});

test('A6: batch detects revoked keys, damaged signatures, unattested results and head rollback; strict still withholds', async t => {
  const { db, put, call, key_id } = await setup(t);
  await put('relay.a');
  await put('relay.b');
  await put('relay.c', {}, false);
  db.raw.exec("UPDATE memory_receipt_attestations SET signature_b64='AA' WHERE seq=2");
  let out = data(await call('advisory', 'list_facts'));
  assert.deepEqual(out.facts.map(f => f.attestation.status), ['verified', 'tampered', 'unsigned']);
  assert.equal(out.facts[1].attestation.reason, 'SIGNATURE_INVALID');
  out = data(await call('strict', 'list_facts'));
  assert.deepEqual(out.facts.map(f => f.id), ['relay.a']);
  assert.equal(out.tampered_blocked_count, 2);

  await revokeOwnerKey(db, owner, { key_id });
  db.raw.exec(`UPDATE memory_attestation_revocation_thresholds SET cutoff_seq=0 WHERE collection_id='shared'`);
  out = data(await call('advisory', 'list_facts'));
  assert.equal(out.facts[0].attestation.reason, 'KEY_REVOKED');

  db.raw.exec(`UPDATE memory_attestation_revocation_thresholds SET cutoff_seq=2,cutoff_hash=(
    SELECT chain_hash FROM memory_receipt_attestations WHERE seq=2
  ) WHERE collection_id='shared'`);
  db.raw.exec(`INSERT INTO memory_versions SELECT owner_id,collection_id,fact_id,version+1,operation,payload_json,actor,recorded_at_ms
    FROM memory_versions WHERE fact_id='relay.a'`);
  out = data(await call('advisory', 'list_facts'));
  assert.equal(out.tampered_blocked_count, 1);
  assert.ok(!out.facts.some(f => f.id === 'relay.a'));
});

test('A6: advisory batch refuses an earlier result when another handle changes it during a later crypto await', async t => {
  const { dbPath, call, put } = await setup(t);
  await put('relay.a');
  await put('relay.b');
  const other = new DatabaseSync(dbPath);
  t.after(() => other.close());
  const subtle = crypto.subtle, nativeVerify = subtle.verify;
  let verifies = 0;
  subtle.verify = async function (...args) {
    const result = await Reflect.apply(nativeVerify, this, args);
    if (++verifies === 2) other.exec("UPDATE memory_facts SET deleted=1 WHERE id='relay.a'");
    return result;
  };
  try {
    const result = await call('advisory', 'list_facts');
    assert.equal(verifies, 2);
    assert.equal(result.error.data.reason, 'READ_SNAPSHOT_CHANGED');
    assert.doesNotMatch(JSON.stringify(result), /Fictional observatory relay/);
  } finally { delete subtle.verify; }
  assert.deepEqual(data(await call('advisory', 'list_facts')).facts.map(f => f.id), ['relay.b']);
});

test('A6: receipt after a signed purge verifies; crossing expiry while verifying withholds the page', async t => {
  const { call, put, purge } = await setup(t);
  const expires = Date.now() + 60_000;
  await put('relay.a');
  await purge('relay.a');
  await put('relay.b', { expires_at: new Date(expires).toISOString() });
  await put('relay.c');
  const before = data(await call('advisory', 'list_facts')).facts;
  assert.deepEqual(before.map(f => [f.id, f.attestation.status]), [['relay.b', 'verified'], ['relay.c', 'verified']]);
  const subtle = crypto.subtle, nativeVerify = subtle.verify, clock = Date.now;
  subtle.verify = async function (...args) {
    const result = await Reflect.apply(nativeVerify, this, args);
    Date.now = () => expires;
    return result;
  };
  try {
    const out = await call('advisory', 'list_facts');
    assert.equal(out.error.data.reason, 'READ_SNAPSHOT_CHANGED');
    assert.doesNotMatch(JSON.stringify(out), /Fictional observatory relay/);
  } finally { delete subtle.verify; Date.now = clock; }
});

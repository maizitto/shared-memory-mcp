/** Hardening pass 2 regressions (N4, H8, L6, L7). Fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal, assistantPrincipal, matchesVerifiedPayload, applyAttestation } from '../../local/runtime.mjs';
import { createLocalKey, loadLocalSigner, signReceiptsForProposals } from '../../local/keys.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { purgeFactDirect } from '../../local/studio/actions.mjs';
import { proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';
import { purgeFact } from '../../src/memory/retention.mjs';
import { resolveDependencyClosure } from '../../src/memory/evidence.mjs';
import { studio, location } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const OWNER = ownerPrincipal({ collections: ['shared'] });

test('N4: strict mode fails closed on re-read and verify faults, rejects rolled-back heads, and allows explicit historical versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-n4-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'n4 fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.signed', content: 'Fictional Aurora signed fact.' }, undefined, { signer });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.unsigned', content: 'Fictional Orion unsigned fact.' });
    const strict = createLocalContext(db, { client: 'n4-test', collections: ['shared'], attestationMode: 'strict' });

    // Fault on the second collection re-read (the strict filter's read), never leaking Orion.
    const originalPrepare = db.prepare.bind(db);
    let collectionReads = 0;
    db.prepare = (sql, ...rest) => {
      if (sql.includes('ORDER BY f.id LIMIT') && ++collectionReads === 2) throw new Error('fixture read fault');
      return originalPrepare(sql, ...rest);
    };
    const collectionRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'memory://shared' } }), strict);
    db.prepare = originalPrepare;
    const collectionMsg = JSON.parse(collectionRaw);
    assert.equal(collectionMsg.error?.code, -32001);
    assert.equal(collectionMsg.error?.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(collectionRaw, /Orion/);

    // Fault during pointwise verification of one signed resource: clean tampered error, no text.
    let failReceipts = true;
    db.prepare = (sql, ...rest) => {
      if (failReceipts && sql.includes('FROM memory_receipts')) throw new Error('fixture verify fault');
      return originalPrepare(sql, ...rest);
    };
    const singleRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'memory://shared/n4.signed' } }), strict);
    db.prepare = originalPrepare;
    const singleMsg = JSON.parse(singleRaw);
    assert.equal(singleMsg.error?.code, -32001);
    assert.equal(singleMsg.error?.message, 'TAMPERED_RECORD');
    assert.doesNotMatch(singleRaw, /Aurora/);

    // Rolled-back head: an authentic old version must not pass as the current head; explicit version=1 still reads.
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.rollback', content: 'Fictional Vega first.' }, undefined, { signer });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.rollback', content: 'Fictional Vega second.' }, undefined, { signer });
    db.raw.exec("UPDATE memory_facts SET version=1 WHERE owner_id='local-owner' AND collection_id='shared' AND id='n4.rollback'");
    const currentRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.rollback' } } }), strict);
    const currentMsg = JSON.parse(currentRaw);
    assert.equal(currentMsg.result?.isError, true);
    assert.equal(currentMsg.result?.structuredContent?.error, 'TAMPERED_RECORD');
    assert.equal(currentMsg.result?.structuredContent?.reason, 'HEAD_VERSION_ROLLBACK');
    assert.doesNotMatch(currentRaw, /Vega first/);
    const historicalRaw = await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.rollback', version: 1 } } }), strict);
    const historicalMsg = JSON.parse(historicalRaw);
    assert.equal(historicalMsg.result?.isError, false);
    assert.equal(historicalMsg.result?.structuredContent?.content, 'Fictional Vega first.');
    assert.equal(historicalMsg.result?.structuredContent?.attestation?.status, 'verified');
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H4: matchesVerifiedPayload binds the served snapshot to the signed payload', () => {
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's' }, { content: 'fictional a', source: 's', observed_at: '2026-01-01T00:00:00Z' }), true);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's' }, null), false);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's', observed_at: '2026-01-01T00:00:00Z' }, { content: 'fictional a', source: 's', observed_at: '2026-01-02T00:00:00Z' }), false);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's', expires_at: null }, { content: 'fictional a', source: 's' }), true);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's', links: [] }, { content: 'fictional a', source: 's' }), false);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's', witnesses: [{ kind: 'file_exists', path: 'x' }] }, { content: 'fictional a', source: 's', witnesses: [] }), false);
  assert.equal(matchesVerifiedPayload({ content: 'fictional a', source: 's' }, { content: 'fictional\u0000 a', source: 's' }, { cleaned: true }), true);
  assert.equal(matchesVerifiedPayload({ content: 'fictional ALTERED a', source: 's' }, { content: 'fictional a', source: 's' }, { cleaned: true }), false);
});

test('H4: TOCTOU payload swap between read and verification is blocked on every surface', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h4-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'h4 fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h4.toctou', content: 'Fictional H4 original fact.' }, undefined, { signer });
    const strict = createLocalContext(db, { client: 'h4-test', collections: ['shared'], attestationMode: 'strict' });

    const originalPrepare = db.prepare.bind(db);
    const row = await originalPrepare('SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1')
      .bind(OWNER.owner_id, 'shared', 'h4.toctou').first();
    const originalPayload = row.payload_json;
    const alteredPayload = JSON.stringify({ ...JSON.parse(originalPayload), content: 'Fictional H4 ALTERED fact.' });
    const setPayload = payload => db.raw.prepare('UPDATE memory_versions SET payload_json=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1')
      .run(payload, OWNER.owner_id, 'shared', 'h4.toctou');

    // Serve the altered row, then restore the authentic payload when the verifier first reads memory_purges.
    const withToctou = async line => {
      setPayload(alteredPayload);
      let restored = false;
      db.prepare = (sql, ...rest) => {
        if (!restored && sql.includes('FROM memory_purges')) {
          restored = true;
          setPayload(originalPayload);
        }
        return originalPrepare(sql, ...rest);
      };
      try {
        return { raw: await handleLine(line, strict), restored };
      } finally {
        db.prepare = originalPrepare;
        setPayload(originalPayload);
      }
    };
    const assertBlocked = ({ raw, restored }, label, expectedReason) => {
      assert.equal(restored, true, `${label}: verifier read memory_purges after the served snapshot`);
      assert.doesNotMatch(raw, /ALTERED/, `${label}: no altered payload text`);
      assert.doesNotMatch(raw, /"status":"verified"/, `${label}: never reported verified`);
      if (expectedReason) {
        const msg = JSON.parse(raw);
        assert.equal(msg.error?.data?.reason ?? msg.result?.structuredContent?.reason, expectedReason, `${label}: reason`);
      }
    };
    const line = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

    const got = await withToctou(line(21, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'h4.toctou' } }));
    assertBlocked(got, 'get_fact', 'PAYLOAD_SNAPSHOT_MISMATCH');
    const gotMsg = JSON.parse(got.raw);
    assert.equal(gotMsg.result?.isError, true);
    assert.equal(gotMsg.result?.structuredContent?.reason, 'PAYLOAD_SNAPSHOT_MISMATCH');

    const listed = await withToctou(line(22, 'tools/call', { name: 'list_facts', arguments: { collection: 'shared' } }));
    assertBlocked(listed, 'list_facts');
    const listedMsg = JSON.parse(listed.raw);
    assert.equal(listedMsg.result?.structuredContent?.tampered_blocked_count, 1);
    assert.equal(listedMsg.result?.structuredContent?.facts?.length, 0);

    const searched = await withToctou(line(23, 'tools/call', { name: 'search_facts', arguments: { collection: 'shared', query: 'h4.toctou' } }));
    assertBlocked(searched, 'search_facts');
    const searchedMsg = JSON.parse(searched.raw);
    assert.equal(searchedMsg.result?.structuredContent?.tampered_blocked_count, 1);
    assert.equal(searchedMsg.result?.structuredContent?.candidates?.length, 0);
    assert.equal(searchedMsg.result?.structuredContent?.evidence, 'no_candidates');

    const single = await withToctou(line(24, 'resources/read', { uri: 'memory://shared/h4.toctou' }));
    assertBlocked(single, 'resources/read single', 'PAYLOAD_SNAPSHOT_MISMATCH');
    assert.equal(JSON.parse(single.raw).error?.code, -32001);

    const collection = await withToctou(line(25, 'resources/read', { uri: 'memory://shared' }));
    assertBlocked(collection, 'resources/read collection');
    const collectionMsg = JSON.parse(collection.raw);
    assert.match(collectionMsg.result?.contents?.[0]?.text ?? '', /1 fact\(s\) blocked and withheld/);

    const prompt = await withToctou(line(26, 'prompts/get', { name: 'memory-context', arguments: { collection: 'shared' } }));
    assertBlocked(prompt, 'prompts/get memory-context', 'PAYLOAD_SNAPSHOT_MISMATCH');
    assert.equal(JSON.parse(prompt.raw).error?.code, -32001);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H4: TOCTOU alteration of memory_versions.actor / recorded_at_ms is blocked on every surface', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h4m-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'h4 meta fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h4.meta', content: 'Fictional H4 meta fact.' }, undefined, { signer });
    const strict = createLocalContext(db, { client: 'h4-test', collections: ['shared'], attestationMode: 'strict' });
    const originalPrepare = db.prepare.bind(db);
    const orig = await originalPrepare('SELECT actor,recorded_at_ms FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1')
      .bind(OWNER.owner_id, 'shared', 'h4.meta').first();
    const setMeta = (actor, ms) => db.raw.prepare('UPDATE memory_versions SET actor=?,recorded_at_ms=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=1')
      .run(actor, ms, OWNER.owner_id, 'shared', 'h4.meta');
    const line = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
    for (const [kind, actor, ms] of [['actor', 'ALTERED-ACTOR', orig.recorded_at_ms], ['recorded_at_ms', orig.actor, 4102444800000]]) {
      const altered = kind === 'actor' ? /ALTERED/ : /2100-01-01/;
      const run = async l => {
        setMeta(actor, ms);
        let restored = false;
        db.prepare = (sql, ...rest) => {
          if (!restored && sql.includes('FROM memory_purges')) { restored = true; setMeta(orig.actor, orig.recorded_at_ms); }
          return originalPrepare(sql, ...rest);
        };
        try { return { raw: await handleLine(l, strict), restored }; } finally { db.prepare = originalPrepare; setMeta(orig.actor, orig.recorded_at_ms); }
      };
      const surfaces = [
        ['get_fact', line(31, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'h4.meta' } })],
        ['list_facts', line(32, 'tools/call', { name: 'list_facts', arguments: { collection: 'shared' } })],
        ['search_facts', line(33, 'tools/call', { name: 'search_facts', arguments: { collection: 'shared', query: 'h4.meta' } })],
        ['get_memory_changes', line(34, 'tools/call', { name: 'get_memory_changes', arguments: { collection: 'shared' } })],
        ['resources/read single', line(35, 'resources/read', { uri: 'memory://shared/h4.meta' })],
      ];
      for (const [label, l] of surfaces) {
        const { raw } = await run(l);
        assert.doesNotMatch(raw, altered, `${kind} ${label}: no altered value`);
        assert.doesNotMatch(raw, /"status":"verified"/, `${kind} ${label}: never verified`);
        assert.doesNotMatch(raw, /verified_meta|verified_payload/, `${kind} ${label}: no verifier internals`);
      }
    }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H4: get_memory_changes blocks a created entry without content but with altered source in strict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h4c-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'h4 changes fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h4.chg', content: 'Fictional H4 change fact.' }, undefined, { signer });
    const strict = createLocalContext(db, { client: 'h4-test', collections: ['shared'], attestationMode: 'strict' });
    const fake = { id: 'h4.chg', version: 1, collection: 'shared', change: 'created', source: 'ALTERED source' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 41, result: { content: [{ type: 'text', text: JSON.stringify({ changes: [fake] }) }], structuredContent: { changes: [fake] } } });
    const request = JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'get_memory_changes', arguments: { collection: 'shared' } } });
    const raw = await applyAttestation(body, request, strict, 'strict');
    assert.doesNotMatch(raw, /ALTERED/);
    assert.ok(JSON.parse(raw).result.structuredContent.tampered_blocked_count >= 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H4: get_memory_changes accepts only pure deleted/purged tombstones; any extra field is blocked in strict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h4d-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'h4 tombstone fictional key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h4.tomb', content: 'Fictional H4 tombstone fact.' }, undefined, { signer });
    const strict = createLocalContext(db, { client: 'h4-test', collections: ['shared'], attestationMode: 'strict' });
    const request = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'get_memory_changes', arguments: { collection: 'shared' } } });
    const run = async entry => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 42, result: { content: [{ type: 'text', text: JSON.stringify({ changes: [entry] }) }], structuredContent: { changes: [entry] } } });
      return JSON.parse(await applyAttestation(body, request, strict, 'strict')).result.structuredContent;
    };
    for (const change of ['deleted', 'purged']) {
      const ok = await run({ id: 'h4.tomb', version: 1, change });
      assert.equal(ok.changes.length, 1); assert.equal(ok.tampered_blocked_count, 0);
    }
    const bad = [
      { actor: 'ALTERED' }, { recorded_at_utc: 'ALTERED' }, { content: 'Fictional H4 tombstone fact.' },
    ];
    for (const change of ['deleted', 'purged']) for (const extra of bad) {
      const out = await run({ id: 'h4.tomb', version: 1, change, ...extra });
      assert.equal(out.changes.length, 0, JSON.stringify(extra)); assert.equal(out.tampered_blocked_count, 1);
    }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('N4: a strict verifier exception becomes JSON-RPC -32001 TAMPERED_RECORD/VERIFY_FAILED on every surface', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-n4-verifier-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    await createLocalKey(db, { keysDir, label: 'n4 verifier key' });
    const signer = await loadLocalSigner({ keysDir });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.fault', content: 'Fictional N4 fault marker.' }, undefined, { signer });
    const proposal = await proposeFact(db, assistantPrincipal({ collections: ['shared'] }), {
      collection: 'shared', fact_id: 'n4.put', operation: 'put', expected_version: 0,
      content: 'Fictional N4 put marker.', source: 'n4 fixture'
    });
    const approved = await approveAndWrite(db, OWNER, { collection: 'shared', items: [{ proposal_id: proposal.proposal_id, expected_digest: proposal.digest }] });
    assert.deepEqual(approved.written, [proposal.proposal_id]);
    await signReceiptsForProposals(db, { owner_id: OWNER.owner_id, collection_id: 'shared', proposalIds: [proposal.proposal_id], signer });
    await setFactDirect(db, { collection: 'shared', fact_id: 'n4.unsigned', content: 'Fictional N4 unsigned marker.' });

    const strict = createLocalContext(db, { client: 'n4-test', collections: ['shared'], attestationMode: 'strict' });
    const originalPrepare = db.prepare.bind(db);
    const withVerifyFault = async (line, matches = sql => sql.includes('FROM memory_purges')) => {
      let injected = false;
      db.prepare = (sql, ...rest) => {
        if (!injected && matches(sql)) { injected = true; throw new Error('fixture purge verify fault'); }
        return originalPrepare(sql, ...rest);
      };
      try {
        return { raw: await handleLine(line, strict), injected };
      } finally {
        db.prepare = originalPrepare;
      }
    };
    const line = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const assertProtocolError = ({ raw, injected }, label, markers) => {
      assert.equal(injected, true, `${label}: fault injected in verification`);
      const msg = JSON.parse(raw);
      assert.equal(msg.error?.code, -32001, `${label}: error.code`);
      assert.equal(msg.error?.message, 'TAMPERED_RECORD', `${label}: error.message`);
      assert.equal(msg.error?.data?.reason, 'VERIFY_FAILED', `${label}: error.data.reason`);
      for (const marker of markers) assert.equal(raw.includes(marker), false, `${label}: no fact text (${marker})`);
    };
    const allMarkers = ['Fictional N4 fault marker.', 'Fictional N4 put marker.', 'Fictional N4 unsigned marker.'];

    assertProtocolError(await withVerifyFault(line(31, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.fault' } })), 'get_fact current', allMarkers);
    assertProtocolError(await withVerifyFault(line(32, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.fault', version: 1 } })), 'get_fact version', allMarkers);
    assertProtocolError(await withVerifyFault(line(33, 'tools/call', { name: 'list_facts', arguments: { collection: 'shared' } })), 'list_facts', allMarkers);
    assertProtocolError(await withVerifyFault(line(34, 'tools/call', { name: 'search_facts', arguments: { collection: 'shared', query: 'n4.fault' } })), 'search_facts', allMarkers);
    // get_memory_changes reads memory_purges itself before verification: target only the verifier's fact purge lookup.
    const verifyPurgeQuery = sql => sql.includes('FROM memory_purges') && sql.includes('fact_id=?');
    assertProtocolError(await withVerifyFault(line(35, 'tools/call', { name: 'get_memory_changes', arguments: { collection: 'shared', since: '2000-01-01' } }), verifyPurgeQuery), 'get_memory_changes', allMarkers);
    assertProtocolError(await withVerifyFault(line(36, 'tools/call', { name: 'put_fact', arguments: { collection: 'shared', proposal_id: proposal.proposal_id } })), 'put_fact', allMarkers);
    assertProtocolError(await withVerifyFault(line(37, 'resources/read', { uri: 'memory://shared/n4.fault' })), 'resources/read single', allMarkers);
    assertProtocolError(await withVerifyFault(line(38, 'resources/read', { uri: 'memory://shared' })), 'resources/read collection', allMarkers);
    assertProtocolError(await withVerifyFault(line(39, 'prompts/get', { name: 'memory-context', arguments: { collection: 'shared' } })), 'prompts/get', allMarkers);

    // A normal unsigned record keeps the existing strict tool behavior (no protocol error, blocked without text).
    const unsignedRaw = await handleLine(line(40, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.unsigned' } }), strict);
    const unsignedMsg = JSON.parse(unsignedRaw);
    assert.equal(unsignedMsg.error, undefined);
    assert.equal(unsignedMsg.result?.isError, true);
    assert.equal(unsignedMsg.result?.structuredContent?.error, 'TAMPERED_RECORD');
    assert.equal(unsignedMsg.result?.structuredContent?.reason, 'UNSIGNED_RECEIPT');
    assert.doesNotMatch(unsignedRaw, /Fictional N4 unsigned marker/);

    const listRaw = await handleLine(line(41, 'tools/call', { name: 'list_facts', arguments: { collection: 'shared' } }), strict);
    const listData = JSON.parse(listRaw).result?.structuredContent;
    assert.equal(listData?.tampered_blocked_count, 1);
    assert.equal(listData?.facts?.some(fact => fact.id === 'n4.unsigned'), false);
    assert.equal(listData?.facts?.find(fact => fact.id === 'n4.fault')?.attestation?.status, 'verified');

    const searchRaw = await handleLine(line(42, 'tools/call', { name: 'search_facts', arguments: { collection: 'shared', query: 'n4.unsigned' } }), strict);
    const searchData = JSON.parse(searchRaw).result?.structuredContent;
    assert.equal(searchData?.tampered_blocked_count, 1);
    assert.equal(searchData?.candidates?.length, 0);

    const signedRaw = await handleLine(line(43, 'tools/call', { name: 'get_fact', arguments: { collection: 'shared', id: 'n4.fault' } }), strict);
    const signedData = JSON.parse(signedRaw).result?.structuredContent;
    assert.equal(signedData?.attestation?.status, 'verified');
    assert.equal('verified_payload' in (signedData?.attestation ?? {}), false);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('H8: Studio Library and Inbox redirect to *_unsigned notices when receipt signing fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h8-'));
  const keysDir = join(root, 'locked-keys');
  const t = await studio({ pages: [library, inbox], keysDir });
  try {
    // Encrypted key without passphrase: the record saves, but signing fails with a warning.
    await createLocalKey(t.db, { keysDir, label: 'fictional locked key', passphrase: 'fictional passphrase' });
    const saved = await t.post('/library/save', {
      collection: 'shared', fact_id: 'h8.unsigned', expected_version: '0', content: 'Fictional H8 unsigned save.', source: 'h8 test'
    });
    assert.equal(saved.status, 303);
    const savedUrl = location(saved);
    assert.equal(savedUrl.searchParams.get('notice'), 'saved_unsigned');
    const savedPage = await (await t.get(savedUrl.pathname + savedUrl.search)).text();
    assert.match(savedPage, /Saved, but receipt signing failed \(record is unsigned\)\./);

    const p = await t.propose('h8.inbox.unsigned', 'Fictional H8 inbox fact.');
    const approved = await t.post('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
    assert.equal(approved.status, 303);
    const approvedUrl = location(approved);
    assert.equal(approvedUrl.searchParams.get('notice'), 'approved_unsigned');
    const approvedPage = await (await t.get(approvedUrl.pathname + approvedUrl.search)).text();
    assert.match(approvedPage, /Proposal approved and saved, but receipt signing failed \(record is unsigned\)\./);
    const attested = await t.db.prepare('SELECT COUNT(*) AS n FROM memory_receipt_attestations').first();
    assert.equal(attested.n, 0);
  } finally {
    await t.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('H8: purgeFactDirect signs an already_purged fact idempotently when its purge attestation is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hardening-h8-purge-'));
  const keysDir = join(root, 'keys');
  const db = await openLocalDb(':memory:');
  try {
    const key = await createLocalKey(db, { keysDir, label: 'fictional purge key' });
    await setFactDirect(db, { collection: 'shared', fact_id: 'h8.purged', content: 'Fictional H8 purge retry.' });
    await purgeFact(db, OWNER, { collection: 'shared', fact_id: 'h8.purged' });
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purge_attestations').first()).n, 0);

    const base = { collection: 'shared', fact_id: 'h8.purged', expected_version: 1, confirm: 'permanent' };
    const resumed = await purgeFactDirect(db, OWNER, base, { keysDir });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.already_purged, true);
    assert.equal(resumed.signed, true);
    const attestations = await db.prepare('SELECT key_id, seq FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(OWNER.owner_id, 'shared', 'h8.purged').all();
    assert.equal(attestations.results.length, 1);
    assert.equal(attestations.results[0].key_id, key.key_id);

    const again = await purgeFactDirect(db, OWNER, base, { keysDir });
    assert.equal(again.ok, true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM memory_purge_attestations').first()).n, 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('L6: resolveDependencyClosure re-expands a node first reached at maxDepth when it reappears shallower', () => {
  const row = (id, payload) => ({ id, version: 1, deleted: 0, payload_json: JSON.stringify({ content: `fictional-${id}`, ...payload }) });
  const rowsById = new Map([
    ['A', row('A', { links: [{ target_id: 'X', type: 'depends_on' }] })],
    ['X', row('X', { links: [{ target_id: 'Y', type: 'depends_on' }] })],
    ['Y', row('Y', {})]
  ]);
  const result = resolveDependencyClosure(['A', 'X'], rowsById, { maxDepth: 1 });
  assert.ok(result.ordered_ids.includes('Y'), 'Y must be included after X is re-expanded as a direct seed');
  assert.ok(result.ordered_ids.indexOf('Y') < result.ordered_ids.indexOf('X'));
  assert.deepEqual(result.dependencies_added, ['Y']);
  assert.deepEqual(result.depth_truncated, []);

  const truncated = resolveDependencyClosure(['A'], new Map([
    ['A', row('A', { links: [{ target_id: 'B', type: 'depends_on' }] })],
    ['B', row('B', { links: [{ target_id: 'C', type: 'depends_on' }] })],
    ['C', row('C', {})]
  ]), { maxDepth: 1 });
  assert.deepEqual(truncated.ordered_ids, ['B', 'A']);
  assert.deepEqual(truncated.depth_truncated, ['B']);
});

test('L7: verify-evidence marks unverifiable witnesses as incomplete in JSON and text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hardening-l7-'));
  const dbPath = join(dir, 'memory.db');
  const workspace = join(dir, 'workspace');
  const outside = join(dir, 'outside.txt');
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(outside, 'fictional outside file\n');
    await symlink(outside, join(workspace, 'link.txt'));
    const db = await openLocalDb(dbPath);
    try {
      const writer = assistantPrincipal({ collections: ['shared'] });
      const owner = ownerPrincipal({ collections: ['shared'] });
      const proposal = await proposeFact(db, writer, {
        collection: 'shared', fact_id: 'l7.fact', operation: 'put', expected_version: 0,
        content: 'Fictional L7 unverifiable witness fact.', source: 'l7 fixture',
        observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z',
        witnesses: [{ kind: 'file_exists', path: 'link.txt' }]
      });
      const written = await approveAndWrite(db, owner, { collection: 'shared', items: [{ proposal_id: proposal.proposal_id, expected_digest: proposal.digest }] });
      assert.ok(written.written.includes(proposal.proposal_id));
    } finally { db.close(); }

    const run = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'verify-evidence', '--workspace', workspace, '--json', '--db', dbPath], {
      encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.drifted, false);
    assert.equal(report.complete, false);
    assert.equal(report.unverifiable_count, 1);
    assert.equal(report.summary.workspace_unverifiable, 1);

    const text = spawnSync(process.execPath, ['--experimental-sqlite', CLI, 'verify-evidence', '--workspace', workspace, '--db', dbPath], {
      encoding: 'utf8', env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
    });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /INCOMPLETE: 1 unverifiable witness\(es\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

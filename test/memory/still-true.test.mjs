/** Facts that go out of date: setFactDirect expiry handling, confirmFactDirect, and Studio "Still true". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { ownerPrincipal, assistantPrincipal } from '../../local/runtime.mjs';
import { setFactDirect, confirmFactDirect, reviseAndApprove, listPending } from '../../local/review.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { proposeFact } from '../../src/memory/ledger.mjs';
import { createLocalKey, loadLocalSigner, verifyLocalDatabase } from '../../local/keys.mjs';
import { generateOwnerKeyPair, registerOwnerKey, publicKeyFingerprint } from '../../src/memory/attestation.mjs';
import { findObsolescence } from '../../src/memory/living.mjs';
import { currentRows, getFact, MemoryError } from '../../src/memory/ledger.mjs';
import { studio, location } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as health from '../../local/studio/pages/health.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';

const owner = ownerPrincipal({ collections: ['shared'] });
const futureDate = (days = 365) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
const pastDate = (days = 400) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) + 'T00:00:00.000Z';

async function withDb(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'still-true-'));
  const db = await openLocalDb(join(dir, 'memory.db'));
  try { await fn(db, dir); } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
}

async function ageFact(db, id, { observed_at = pastDate(400), valid_from = pastDate(400), recorded_at_ms = Date.now() - 400 * 86400000 } = {}) {
  const row = await db.prepare('SELECT version, payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? ORDER BY version DESC LIMIT 1')
    .bind(owner.owner_id, 'shared', id).first();
  const payload = JSON.parse(row.payload_json);
  payload.observed_at = observed_at;
  payload.valid_from = valid_from;
  await db.prepare('UPDATE memory_versions SET payload_json=?, recorded_at_ms=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?')
    .bind(JSON.stringify(payload), recorded_at_ms, owner.owner_id, 'shared', id, row.version).run();
}

const snapshot = async db => {
  const out = {};
  for (const t of ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts']) {
    out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
  }
  return JSON.stringify(out);
};

test('setFactDirect preserves future expiry, drops past expiry, accepts null and explicit dates, returns expires_at', async () => {
  await withDb(async db => {
    const future = futureDate(400);
    const created = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.keep', content: 'Aurora uses pnpm.', valid_from: pastDate(10), observed_at: pastDate(10), expires_at: future }, owner);
    assert.equal(created.version, 1);
    assert.equal(created.expires_at, future);

    // Omitting expires_at keeps future expiry.
    const kept = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.keep', content: 'Aurora uses pnpm 10.' }, owner);
    assert.equal(kept.version, 2);
    assert.equal(kept.expires_at, future);
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'exp.keep' })).expires_at, future);

    // Explicit string overrides expiry.
    const explicit = futureDate(700);
    const changed = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.keep', content: 'Aurora uses pnpm 10.1.', expires_at: explicit }, owner);
    assert.equal(changed.expires_at, explicit);
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'exp.keep' })).expires_at, explicit);

    // Explicit null removes expiry.
    const cleared = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.keep', content: 'Aurora uses pnpm always.', expires_at: null }, owner);
    assert.equal(cleared.expires_at, null);
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'exp.keep' })).expires_at, null);

    // Past expiry is dropped when omitted so the corrected text is not immediately invisible.
    const expired = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.past', content: 'Old temporary rule.', valid_from: pastDate(200), observed_at: pastDate(200), expires_at: pastDate(10) }, owner);
    assert.equal(expired.expires_at, pastDate(10));
    const revived = await setFactDirect(db, { collection: 'shared', fact_id: 'exp.past', content: 'Updated permanent rule.' }, owner);
    assert.equal(revived.version, 2);
    assert.equal(revived.expires_at, null);
    const fact = await getFact(db, owner, { collection: 'shared', id: 'exp.past' });
    assert.equal(fact.expires_at, null);
    assert.equal(fact.content, 'Updated permanent rule.');

    // Invalid explicit expiry still fails validation.
    await assert.rejects(() => setFactDirect(db, { collection: 'shared', fact_id: 'exp.bad', content: 'Bad.', expires_at: 'not-a-date' }, owner), { code: 'INVALID_TIME' });
    await assert.rejects(() => setFactDirect(db, { collection: 'shared', fact_id: 'exp.bad', content: 'Bad.', valid_from: futureDate(10), expires_at: futureDate(5) }, owner), { code: 'INVALID_VALIDITY' });
  });
});

test('setFactDirect keeps today default for valid_from/observed_at when omitted', async () => {
  await withDb(async db => {
    const today = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
    const res = await setFactDirect(db, { collection: 'shared', fact_id: 'defaults.one', content: 'Default dates.' }, owner);
    assert.equal(res.expires_at, null);
    const fact = await getFact(db, owner, { collection: 'shared', id: 'defaults.one' });
    assert.equal(fact.observed_at, today);
    assert.equal(fact.valid_from, today);
    assert.equal(fact.expires_at, null);
  });
});

test('confirmFactDirect keeps all fields, clears possibly_stale, and is idempotent same UTC day', async () => {
  await withDb(async db => {
    const future = futureDate(300);
    const oldDate = pastDate(400);
    const links = [{ type: 'scoped_to', target_id: 'aurora.core' }];
    const witnesses = [{ kind: 'file_exists', path: 'package.json' }];

    await setFactDirect(db, {
      collection: 'shared',
      fact_id: 'confirm.full',
      content: 'Releases run on Thursday.',
      source: 'release handbook',
      observed_at: oldDate,
      valid_from: oldDate,
      expires_at: future,
      links,
      witnesses
    }, owner);
    await ageFact(db, 'confirm.full', { observed_at: oldDate, valid_from: oldDate });

    const beforeFact = await getFact(db, owner, { collection: 'shared', id: 'confirm.full' });
    const beforeObs = findObsolescence(await currentRows(db, owner.owner_id, 'shared'));
    assert.deepEqual(beforeObs.possibly_stale.map(x => x.id), ['confirm.full']);

    const confirmed = await confirmFactDirect(db, { collection: 'shared', fact_id: 'confirm.full', expected_version: 1 }, owner);
    assert.equal(confirmed.version, 2);
    assert.equal(confirmed.expires_at, future);
    assert.equal(confirmed.unchanged, undefined);

    const afterFact = await getFact(db, owner, { collection: 'shared', id: 'confirm.full' });
    assert.equal(afterFact.version, 2);
    assert.equal(afterFact.content, beforeFact.content);
    assert.equal(afterFact.source, beforeFact.source);
    assert.equal(afterFact.valid_from, beforeFact.valid_from);
    assert.equal(afterFact.expires_at, future);
    assert.deepEqual(afterFact.links, links);
    assert.deepEqual(afterFact.witnesses, witnesses);
    assert.equal(afterFact.observed_at.slice(0, 10), new Date().toISOString().slice(0, 10));
    assert.ok(Date.parse(afterFact.recorded_at_utc) > Date.parse(beforeFact.recorded_at_utc));

    const afterObs = findObsolescence(await currentRows(db, owner.owner_id, 'shared'));
    assert.deepEqual(afterObs.possibly_stale, []);

    // Second confirmation on the same UTC day writes nothing.
    const snap = await snapshot(db);
    const second = await confirmFactDirect(db, { collection: 'shared', fact_id: 'confirm.full', expected_version: 2 }, owner);
    assert.equal(second.unchanged, true);
    assert.equal(second.version, 2);
    assert.equal(second.expires_at, future);
    assert.equal(await snapshot(db), snap);
  });
});

test('confirmFactDirect signs the confirmation when a signer exists and second confirm writes nothing', async () => {
  await withDb(async (db, dir) => {
    const keysDir = join(dir, 'keys');
    await createLocalKey(db, { keysDir, label: 'fictional confirm key' });
    const signer = await loadLocalSigner({ keysDir });
    const future = futureDate(300);
    const oldDate = pastDate(400);

    await setFactDirect(db, {
      collection: 'shared',
      fact_id: 'confirm.signed',
      content: 'Signed fact.',
      source: 'handbook',
      observed_at: oldDate,
      valid_from: oldDate,
      expires_at: future
    }, owner, { signer });

    const confirmed = await confirmFactDirect(db, { collection: 'shared', fact_id: 'confirm.signed', expected_version: 1 }, owner, { signer });
    assert.equal(confirmed.version, 2);
    assert.equal(confirmed.expires_at, future);

    const verify = await verifyLocalDatabase(db, { collections: ['shared'] });
    assert.equal(verify.ok, true);
    assert.equal(verify.collections[0].status, 'verified');
    assert.equal(verify.collections[0].verified_count, 2);

    const snap = await snapshot(db);
    const second = await confirmFactDirect(db, { collection: 'shared', fact_id: 'confirm.signed', expected_version: 2 }, owner, { signer });
    assert.equal(second.unchanged, true);
    assert.equal(await snapshot(db), snap);
  });
});

test('confirmFactDirect refusals write nothing and never extend expiry', async () => {
  await withDb(async db => {
    await setFactDirect(db, { collection: 'shared', fact_id: 'ref.expired', content: 'Expired.', valid_from: pastDate(400), observed_at: pastDate(400), expires_at: pastDate(5) }, owner);
    await setFactDirect(db, { collection: 'shared', fact_id: 'ref.future', content: 'Future.', valid_from: futureDate(30), observed_at: pastDate(5) }, owner);
    await setFactDirect(db, { collection: 'shared', fact_id: 'ref.deleted', content: 'Deleted.', valid_from: pastDate(400), observed_at: pastDate(400) }, owner);
    await db.prepare('UPDATE memory_facts SET deleted=1 WHERE owner_id=? AND collection_id=? AND id=?').bind(owner.owner_id, 'shared', 'ref.deleted').run();
    await setFactDirect(db, { collection: 'shared', fact_id: 'ref.old', content: 'Old.', valid_from: pastDate(400), observed_at: pastDate(400) }, owner);
    await ageFact(db, 'ref.old');

    const before = await snapshot(db);
    await assert.rejects(() => confirmFactDirect(db, { collection: 'shared', fact_id: 'no.such.fact' }, owner), err => err instanceof MemoryError && err.code === 'NOT_FOUND');
    await assert.rejects(() => confirmFactDirect(db, { collection: 'shared', fact_id: 'ref.deleted' }, owner), err => err instanceof MemoryError && err.code === 'DELETED_ID');
    await assert.rejects(() => confirmFactDirect(db, { collection: 'shared', fact_id: 'ref.old', expected_version: 9 }, owner), err => err instanceof MemoryError && err.code === 'VERSION_CONFLICT');
    await assert.rejects(() => confirmFactDirect(db, { collection: 'shared', fact_id: 'ref.expired' }, owner), err => err instanceof MemoryError && err.code === 'NOT_CURRENT');
    await assert.rejects(() => confirmFactDirect(db, { collection: 'shared', fact_id: 'ref.future' }, owner), err => err instanceof MemoryError && err.code === 'NOT_CURRENT');
    assert.equal(await snapshot(db), before);
  });
});

test('concurrent correction between read and confirm gives VERSION_CONFLICT and keeps corrected text', async () => {
  await withDb(async db => {
    await setFactDirect(db, { collection: 'shared', fact_id: 'race.fact', content: 'Original text.', valid_from: pastDate(400), observed_at: pastDate(400) }, owner);
    await ageFact(db, 'race.fact');

    let raced = false;
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') return sql => {
          const stmt = target.prepare(sql);
          if (!sql.includes('SELECT f.version,f.deleted,v.payload_json FROM memory_facts')) return stmt;
          return { ...stmt, bind: (...args) => {
            const bound = stmt.bind(...args);
            return { ...bound, async first() {
              const row = await bound.first();
              if (!raced) {
                raced = true;
                await setFactDirect(db, { collection: 'shared', fact_id: 'race.fact', content: 'Corrected concurrently.' }, owner);
              }
              return row;
            } };
          } };
        };
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });

    await assert.rejects(() => confirmFactDirect(wrapped, { collection: 'shared', fact_id: 'race.fact', expected_version: 1 }, owner), { code: 'VERSION_CONFLICT' });
    const fact = await getFact(db, owner, { collection: 'shared', id: 'race.fact' });
    assert.equal(fact.version, 2);
    assert.equal(fact.content, 'Corrected concurrently.');
  });
});

test('Studio Still true button in EN/IT, CSRF refusal, hidden when expired, Health hint, read-only GETs', async () => {
  const t = await studio({ pages: [library, health] });
  try {
    const future = futureDate(200);
    await setFactDirect(t.db, { collection: 'shared', fact_id: 'studio.old', content: 'Still accurate note.', source: 'fixture', observed_at: pastDate(400), valid_from: pastDate(400), expires_at: future }, owner);
    await ageFact(t.db, 'studio.old');
    await setFactDirect(t.db, { collection: 'shared', fact_id: 'studio.exp', content: 'Expired note.', source: 'fixture', observed_at: pastDate(400), valid_from: pastDate(400), expires_at: pastDate(10) }, owner);
    await setFactDirect(t.db, { collection: 'shared', fact_id: 'studio.fut', content: 'Future note.', source: 'fixture', observed_at: pastDate(10), valid_from: futureDate(30) }, owner);

    const beforeGet = await t.snapshot();
    // Health page shows the read-only hint under Possibly stale in EN and IT.
    const healthEn = await (await t.get('/health?collection=shared')).text();
    assert.match(healthEn, /Possibly stale \(1\)/);
    assert.match(healthEn, /Open a fact to confirm it is still true or correct it\./);
    const healthIt = await (await t.get('/health?collection=shared', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
    assert.match(healthIt, /Forse obsoleti \(1\)/);
    assert.match(healthIt, /Apri un fatto per confermare che è ancora vero o per correggerlo\./);

    // Current fact shows button & help text in EN and IT.
    const enHtml = await (await t.get('/library/fact/shared/studio.old')).text();
    assert.match(enHtml, /<form method="post" action="\/library\/confirm">/);
    assert.match(enHtml, />Still true<\/button>/);
    assert.match(enHtml, /Saves the same text again with today's date as last confirmed\. The expiry does not change\./);
    const itHtml = await (await t.get('/library/fact/shared/studio.old', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
    assert.match(itHtml, />È ancora vero<\/button>/);
    assert.match(itHtml, /Salva di nuovo lo stesso testo con la data di oggi come ultima conferma\. La scadenza non cambia\./);

    // Expired and future facts do NOT show the button.
    const expHtml = await (await t.get('/library/fact/shared/studio.exp')).text();
    assert.doesNotMatch(expHtml, /action="\/library\/confirm"/);
    assert.doesNotMatch(expHtml, /Still true/);
    const futHtml = await (await t.get('/library/fact/shared/studio.fut')).text();
    assert.doesNotMatch(futHtml, /action="\/library\/confirm"/);

    // Read-only GETs wrote nothing.
    assert.equal(await t.snapshot(), beforeGet);
    assert.equal((await t.get('/library/confirm')).status, 405);

    // CSRF refused and writes nothing.
    assert.equal((await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.old', expected_version: '1' }, { csrf: 'bad' })).status, 403);
    assert.equal(await t.snapshot(), beforeGet);

    // Confirm expired fact refused with EN/IT not-current notice.
    const expRefuseEn = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.exp', expected_version: '1' });
    assert.equal(expRefuseEn.status, 404);
    assert.match(await expRefuseEn.text(), /This fact is expired or not yet valid\. Confirming does not extend an expiry\./);
    const expRefuseIt = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.exp', expected_version: '1' }, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
    assert.equal(expRefuseIt.status, 404);
    assert.match(await expRefuseIt.text(), /Questo fatto è scaduto o non ancora valido\. La conferma non prolunga la scadenza\./);
    assert.equal(await t.snapshot(), beforeGet);

    // Wrong version refused with 409 EN/IT conflict notice.
    const conflictEn = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.old', expected_version: '9' });
    assert.equal(conflictEn.status, 409);
    assert.match(await conflictEn.text(), /The fact changed meanwhile\. Reload it and check the new text before confirming\./);
    const conflictIt = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.old', expected_version: '9' }, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
    assert.equal(conflictIt.status, 409);
    assert.match(await conflictIt.text(), /Nel frattempo il fatto è cambiato\. Ricaricalo e controlla il nuovo testo prima di confermare\./);
    assert.equal(await t.snapshot(), beforeGet);

    // Successful confirmation redirects with notice=confirmed and keeps expiry.
    const confirmed = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.old', expected_version: '1' });
    assert.equal(confirmed.status, 303);
    assert.equal(location(confirmed).pathname, '/library/fact/shared/studio.old');
    assert.equal(location(confirmed).searchParams.get('notice'), 'confirmed');
    const afterEn = await (await t.get(location(confirmed).pathname + location(confirmed).search)).text();
    assert.match(afterEn, /Confirmed as still true today\. Fact saved; the expiry did not change\./);
    assert.match(afterEn, /Version 2 of 2/);
    const afterIt = await (await t.get(location(confirmed).pathname + location(confirmed).search, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text();
    assert.match(afterIt, /Confermato come ancora vero oggi\. Fatto salvato; la scadenza non cambia\./);
    assert.equal((await getFact(t.db, owner, { collection: 'shared', id: 'studio.old' })).expires_at, future);

    // Second confirmation on same day writes nothing and redirects with already_confirmed.
    const afterFirstSnap = await t.snapshot();
    const again = await t.post('/library/confirm', { collection: 'shared', fact_id: 'studio.old', expected_version: '2' });
    assert.equal(again.status, 303);
    assert.equal(location(again).searchParams.get('notice'), 'already_confirmed');
    assert.equal(await t.snapshot(), afterFirstSnap);
    assert.match(await (await t.get(location(again).pathname + location(again).search)).text(), /Already confirmed today\. Nothing was changed\./);
    assert.match(await (await t.get(location(again).pathname + location(again).search, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } })).text(), /Già confermato oggi\. Nulla è stato modificato\./);
  } finally { await t.cleanup(); }
});

test('Studio Inbox still shows the previous-rejection notice after confirming a fact', async () => {
  const t = await studio({ pages: [library, inbox] });
  try {
    await setFactDirect(t.db, {
      collection: 'shared', fact_id: 'office.studio',
      content: 'Office is in Rome.', source: 'fixture',
      observed_at: pastDate(400), valid_from: pastDate(400)
    }, owner);
    await ageFact(t.db, 'office.studio');

    const first = await t.propose('office.studio', 'Office is in Milan.', { expected_version: 1 });
    const rejected = await t.post('/inbox/reject', { collection: 'shared', proposal_id: first.proposal_id, reason: 'Staying in Rome.' });
    assert.equal(rejected.status, 303);
    t.db.raw.prepare('UPDATE memory_receipts SET committed_at_ms=committed_at_ms-60000 WHERE fact_id=? AND version=1').run('office.studio');
    t.db.raw.prepare('UPDATE memory_local_proposal_outcomes SET decided_at_ms=decided_at_ms-5000 WHERE proposal_id=?').run(first.proposal_id);

    const confirmed = await t.post('/library/confirm', { collection: 'shared', fact_id: 'office.studio', expected_version: '1' });
    assert.equal(confirmed.status, 303);
    assert.equal(location(confirmed).searchParams.get('notice'), 'confirmed');

    await t.propose('office.studio', 'Office is in Milan.', { expected_version: 2 });
    const html = await (await t.get('/inbox')).text();
    assert.match(html, /aria-label="Previous rejection"/);
    assert.match(html, /You rejected this same text on /);
    assert.match(html, /Staying in Rome\./);
  } finally { await t.cleanup(); }
});

/** Run `competing` once, before the first batch that follows `ready` turning true (by default: a proposal is waiting). */
function beforeApproval(db, competing, ready = async target => Boolean(await target.prepare("SELECT 1 AS ok FROM memory_proposals WHERE status='pending'").first())) {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'batch') return async statements => {
        if (!fired && await ready(target)) {
          fired = true;
          await competing();
        }
        return target.batch(statements);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

const leftovers = async db => ({
  unwritten: (await db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status!='consumed'").first()).n,
  unused_approvals: (await db.prepare('SELECT COUNT(*) AS n FROM memory_approvals WHERE consumed_at_ms IS NULL').first()).n,
  outcomes: (await db.prepare('SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes').first()).n
});
const clean = { unwritten: 0, unused_approvals: 0, outcomes: 0 };

test('setFactDirect and confirmFactDirect leave nothing behind when another write wins before approval', async () => {
  await withDb(async db => {
    const old = pastDate(400);
    await setFactDirect(db, { collection: 'shared', fact_id: 'race.set', content: 'First.' }, owner);
    await setFactDirect(db, { collection: 'shared', fact_id: 'race.confirm', content: 'First.', valid_from: old, observed_at: old }, owner);
    const attempts = [
      ['race.set', wrapped => setFactDirect(wrapped, { collection: 'shared', fact_id: 'race.set', content: 'Loser.' }, owner)],
      ['race.confirm', wrapped => confirmFactDirect(wrapped, { collection: 'shared', fact_id: 'race.confirm', expected_version: 1 }, owner)]
    ];
    for (const [id, attempt] of attempts) {
      const wrapped = beforeApproval(db, () => setFactDirect(db, { collection: 'shared', fact_id: id, content: 'Winner.' }, owner));
      await assert.rejects(() => attempt(wrapped), { code: 'VERSION_CONFLICT' });
      assert.equal((await getFact(db, owner, { collection: 'shared', id })).content, 'Winner.');
      assert.deepEqual(await leftovers(db), clean, id);
    }
  });
});

test('setFactDirect keeps the committed version and its proposal when signing fails', async () => {
  await withDb(async (db, dir) => {
    const keysDir = join(dir, 'keys');
    await createLocalKey(db, { keysDir, label: 'fictional failing key' });
    const signer = await loadLocalSigner({ keysDir });
    const failing = { ...signer, sign: async () => { throw new Error('fictional signer failure'); } };
    await assert.rejects(() => setFactDirect(db, { collection: 'shared', fact_id: 'sign.fail', content: 'Committed.' }, owner, { signer: failing }),
      err => err instanceof MemoryError && err.saved?.version === 1);
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'sign.fail' })).content, 'Committed.');
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status='consumed'").first()).n, 1);
  });
});

test('setFactDirect in presence mode leaves no proposal behind when another write wins during authorization', async () => {
  await withDb(async db => {
    const pair = await generateOwnerKeyPair();
    await registerOwnerKey(db, owner, { key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional presence key' });
    const fingerprint = await publicKeyFingerprint(pair.public_jwk);
    await setFactDirect(db, { collection: 'shared', fact_id: 'race.presence', content: 'First.' }, owner);
    const presence = {
      expectedKey: { key_id: pair.key_id, public_jwk: pair.public_jwk },
      authorize: async (payload, digest) => {
        await setFactDirect(db, { collection: 'shared', fact_id: 'race.presence', content: 'Winner.' }, owner);
        return { ok: true, authorization_id: 'a'.repeat(32), digest_prefix: digest.slice(0, 12), expires_at_ms: Date.now() + 120000, key_fingerprint: fingerprint };
      },
      sign: async () => { throw new Error('nothing to sign'); }
    };
    await assert.rejects(() => setFactDirect(db, { collection: 'shared', fact_id: 'race.presence', content: 'Loser.' }, owner, { presence }), { code: 'VERSION_CONFLICT' });
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'race.presence' })).content, 'Winner.');
    assert.deepEqual(await leftovers(db), clean);
  });
});

test('reviseAndApprove discards only its own proposal when another write wins before approval', async () => {
  await withDb(async db => {
    await setFactDirect(db, { collection: 'shared', fact_id: 'race.edit', content: 'First.' }, owner);
    const original = await proposeFact(db, assistantPrincipal({ client: 'fixture', collections: ['shared'] }),
      { request_id: 'race-edit', collection: 'shared', fact_id: 'race.edit', operation: 'put', expected_version: 1, content: 'Proposed.', source: 'fixture' });
    const [pending] = await listPending(db, owner);
    const wrapped = beforeApproval(db, () => setFactDirect(db, { collection: 'shared', fact_id: 'race.edit', content: 'Winner.' }, owner),
      async target => Boolean(await target.prepare("SELECT 1 AS ok FROM memory_proposals WHERE creator LIKE '%owner-edit%'").first()));
    assert.equal(await reviseAndApprove(wrapped, pending, 'Edited.', owner), 'skipped (the fact changed meanwhile; review again)');
    assert.equal((await getFact(db, owner, { collection: 'shared', id: 'race.edit' })).content, 'Winner.');
    const rows = (await db.prepare("SELECT id,status FROM memory_proposals WHERE status!='consumed'").all()).results;
    assert.deepEqual(rows.map(r => [r.id, r.status]), [[original.proposal_id, 'pending']]);
    const { unused_approvals, outcomes } = await leftovers(db);
    assert.deepEqual({ unused_approvals, outcomes }, { unused_approvals: 0, outcomes: 0 });
  });
});

for (const when of ['during authorization', 'just before approval']) {
  test(`Studio presence save leaves no proposal behind when another write wins ${when}`, async () => {
    await withDb(async db => {
      const pair = await generateOwnerKeyPair();
      await registerOwnerKey(db, owner, { key_id: pair.key_id, public_jwk: pair.public_jwk, label: 'fictional presence key' });
      const fingerprint = await publicKeyFingerprint(pair.public_jwk);
      await setFactDirect(db, { collection: 'shared', fact_id: 'race.studio', content: 'First.' }, owner);
      const win = () => setFactDirect(db, { collection: 'shared', fact_id: 'race.studio', content: 'Winner.' }, owner);
      let authorized = false;
      const presence = {
        expectedKey: { key_id: pair.key_id, public_jwk: pair.public_jwk },
        authorize: async (payload, digest) => {
          if (when === 'during authorization') await win();
          authorized = true;
          return { ok: true, authorization_id: 'a'.repeat(32), digest_prefix: digest.slice(0, 12), expires_at_ms: Date.now() + 120000, key_fingerprint: fingerprint };
        },
        sign: async () => { throw new Error('nothing to sign'); }
      };
      const wrapped = when === 'just before approval'
        ? beforeApproval(db, win, async () => authorized) : db;
      const result = await saveFactDirect(wrapped, owner, { collection: 'shared', fact_id: 'race.studio', content: 'Loser.', expected_version: '1' }, { presence });
      assert.equal(result.code, 'VERSION_CONFLICT');
      assert.equal((await getFact(db, owner, { collection: 'shared', id: 'race.studio' })).content, 'Winner.');
      assert.deepEqual(await leftovers(db), clean);
    });
  });
}

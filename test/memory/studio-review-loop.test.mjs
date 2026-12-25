/** Studio Inbox and web-review tests for the review loop: reject reasons, prior rejections, waiting twins, read-only GET. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location, ORIGIN } from './studio-testkit.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { inboxModel } from '../../local/studio/read-model.mjs';
import { proposalOutcome, waitingTwins, MAX_REASON } from '../../local/proposal-outcomes.mjs';
import { createLocalReviewApp } from '../../local/web-review.mjs';
import * as errors from '../../local/studio/errors.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
beforeEach(async () => { t = await studio({ pages: [inbox] }); });
afterEach(async () => { await t.cleanup(); });

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const getIt = path => t.get(path, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
const postIt = (path, fields) => t.post(path, fields, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
const hiddenVal = (html, name) => new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`).exec(html)?.[1];

test('reject form includes optional reason disclosure on normal and blocked cards in EN and IT', async () => {
  const p = await t.propose('loop.normal', 'Normal proposal text');
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'loop.blocked', content: 'v1', expected_version: 0 });
  const b = await t.propose('loop.blocked', 'Stale update', { expected_version: 1 });
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'loop.blocked', content: 'v2', expected_version: 1 });

  const en = await (await t.get('/inbox')).text();
  const it = await (await getIt('/inbox')).text();

  for (const propId of [p.proposal_id, b.proposal_id]) {
    const rid = `p-${propId}-reason`;
    const enForm = new RegExp(`<form[^>]*action="/inbox/reject"[^>]*>.*?<button class="button button-outline" aria-describedby="p-${propId}-h">Reject</button><details><summary>Add a reason</summary>.*?<label for="${rid}">Reason \\(optional\\)</label><input type="text" id="${rid}" name="reason" value="" maxlength="${MAX_REASON}" aria-describedby="${rid}-hint"><span class="hint" id="${rid}-hint">Optional\\. Assistants connected to this collection can read it\\.</span>.*?</details></form>`, 's');
    const itForm = new RegExp(`<form[^>]*action="/inbox/reject"[^>]*>.*?<button class="button button-outline" aria-describedby="p-${propId}-h">Rifiuta</button><details><summary>Aggiungi un motivo</summary>.*?<label for="${rid}">Motivo \\(facoltativo\\)</label><input type="text" id="${rid}" name="reason" value="" maxlength="${MAX_REASON}" aria-describedby="${rid}-hint"><span class="hint" id="${rid}-hint">Facoltativo\\. Gli assistenti collegati a questa collezione possono leggerlo\\.</span>.*?</details></form>`, 's');
    assert.match(en, enForm);
    assert.match(it, itForm);
    assert.doesNotMatch(en, new RegExp(`id="${rid}"[^>]*required`));
  }
});

test('reject with and without reason works in both languages and records outcomes', async () => {
  const p1 = await t.propose('loop.no-reason-en', 'Text one');
  const r1 = await t.post('/inbox/reject', { collection: 'shared', proposal_id: p1.proposal_id });
  assert.equal(r1.status, 303);
  assert.equal(location(r1).searchParams.get('notice'), 'rejected');
  const o1 = await proposalOutcome(t.db, owner.owner_id, 'shared', p1.proposal_id);
  assert.equal(o1?.outcome, 'rejected');
  assert.equal(o1?.reason, undefined);

  const p2 = await t.propose('loop.reason-en', 'Text two');
  const r2 = await t.post('/inbox/reject', { collection: 'shared', proposal_id: p2.proposal_id, reason: 'Already documented elsewhere.' });
  assert.equal(r2.status, 303);
  assert.equal(location(r2).searchParams.get('notice'), 'rejected');
  const o2 = await proposalOutcome(t.db, owner.owner_id, 'shared', p2.proposal_id);
  assert.equal(o2?.reason, 'Already documented elsewhere.');

  const p3 = await t.propose('loop.no-reason-it', 'Testo tre');
  const r3 = await postIt('/inbox/reject', { collection: 'shared', proposal_id: p3.proposal_id, reason: '   ' });
  assert.equal(r3.status, 303);
  assert.equal(location(r3).searchParams.get('notice'), 'rejected');
  const o3 = await proposalOutcome(t.db, owner.owner_id, 'shared', p3.proposal_id);
  assert.equal(o3?.outcome, 'rejected');
  assert.equal(o3?.reason, undefined);

  const p4 = await t.propose('loop.reason-it', 'Testo quattro');
  const r4 = await postIt('/inbox/reject', { collection: 'shared', proposal_id: p4.proposal_id, reason: 'Non serve più.' });
  assert.equal(r4.status, 303);
  assert.equal(location(r4).searchParams.get('notice'), 'rejected');
  const o4 = await proposalOutcome(t.db, owner.owner_id, 'shared', p4.proposal_id);
  assert.equal(o4?.reason, 'Non serve più.');
});

test('previously_rejected notice shows same_text, same_fact_id, same_deletion and escapes HTML in reason', async () => {
  const xssReason = 'Do not save <img src=x onerror=1> again';

  // Reject a put with HTML in the reason.
  const first = await t.propose('loop.repeat', 'Aurora builds with pnpm.');
  await t.post('/inbox/reject', { collection: 'shared', proposal_id: first.proposal_id, reason: xssReason });

  // Re-propose exact same text under another ID -> same_text.
  const sameText = await t.propose('loop.repeat-copy', 'Aurora builds with pnpm.');
  // Re-propose different text under the same ID -> same_fact_id.
  const sameId = await t.propose('loop.repeat', 'Aurora builds with yarn.');

  // Save a fact, propose deletion, reject deletion, then propose deletion again -> same_deletion.
  await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'loop.keep', content: 'Keep this fact.', expected_version: 0 });
  const del1 = await t.call('propose_fact', { collection: 'shared', fact_id: 'loop.keep', operation: 'delete', expected_version: 1 });
  await t.post('/inbox/reject', { collection: 'shared', proposal_id: del1.proposal_id, reason: 'Still needed.' });
  const del2 = await t.call('propose_fact', { collection: 'shared', fact_id: 'loop.keep', operation: 'delete', expected_version: 1 });

  // Model carries previously_rejected.
  const model = await inboxModel(t.db, owner, { collection: 'shared' });
  assert.equal(model.items.find(i => i.id === sameText.proposal_id)?.previously_rejected?.match, 'same_text');
  assert.equal(model.items.find(i => i.id === sameId.proposal_id)?.previously_rejected?.match, 'same_fact_id');
  assert.equal(model.items.find(i => i.id === del2.proposal_id)?.previously_rejected?.match, 'same_deletion');

  const en = await (await t.get('/inbox')).text();
  const it = await (await getIt('/inbox')).text();

  // Escaped HTML in reason; raw img tag must never appear.
  assert.doesNotMatch(en, /<img src=x onerror=1>/);
  assert.doesNotMatch(it, /<img src=x onerror=1>/);
  assert.match(en, /Reason: Do not save &#60;img src=x onerror=1&#62; again/);
  assert.match(it, /Motivo: Do not save &#60;img src=x onerror=1&#62; again/);

  // Advisory wording in EN and IT.
  assert.match(en, /You rejected this same text on <time datetime="/);
  assert.match(en, /You rejected another text for this ID on <time datetime="/);
  assert.match(en, /You rejected deleting this fact on <time datetime="/);
  assert.match(it, /Hai rifiutato questo stesso testo il <time datetime="/);
  assert.match(it, /Hai rifiutato un altro testo per questo ID il <time datetime="/);
  assert.match(it, /Hai rifiutato l’eliminazione di questo fatto il <time datetime="/);

  // Advice appears before the buttons inside the card.
  const sameTextCard = en.slice(en.indexOf(`id="p-${sameText.proposal_id}-h"`));
  assert.ok(sameTextCard.indexOf('You rejected this same text') < sameTextCard.indexOf('action="/inbox/approve"'));
  assert.match(sameTextCard, /Approve and save/);
  assert.match(sameTextCard, /Reject/);
});

test('INVALID_REASON (>300 chars) returns 400, keeps proposal waiting, preserves reason and return_collection', async () => {
  const p = await t.call('propose_fact', { collection: 'aurora', fact_id: 'loop.long', operation: 'put', expected_version: 0, content: 'Draft', source: 's' });
  const tooLong = '<b>' + 'a'.repeat(MAX_REASON);

  const en = await t.post('/inbox/reject', { collection: 'aurora', proposal_id: p.proposal_id, reason: tooLong, return_collection: 'aurora' });
  assert.equal(en.status, 400);
  const enHtml = await en.text();
  assert.match(enHtml, /The reason must be 300 characters or fewer\./);
  assert.match(enHtml, /The proposal was not rejected and is still waiting\./);
  assert.match(enHtml, /action="\/inbox\/reject"/);
  assert.match(enHtml, new RegExp(`name="collection" value="aurora"`));
  assert.match(enHtml, new RegExp(`name="proposal_id" value="${p.proposal_id}"`));
  assert.match(enHtml, /name="return_collection" value="aurora"/);
  assert.match(enHtml, /href="\/inbox\?collection=aurora">Back to Inbox<\/a>/);
  assert.match(enHtml, /<input type="text"[^>]*name="reason" value="&#60;b&#62;aaa/);

  const it = await postIt('/inbox/reject', { collection: 'aurora', proposal_id: p.proposal_id, reason: tooLong, return_collection: 'aurora' });
  assert.equal(it.status, 400);
  const itHtml = await it.text();
  assert.match(itHtml, /Il motivo deve avere al massimo 300 caratteri\./);
  assert.match(itHtml, /La proposta non è stata rifiutata e resta in attesa\./);

  const row = await t.db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(p.proposal_id).first();
  assert.equal(row?.status, 'pending');
});

test('already_waiting links point to existing heading anchors, or render plain text when target is not in list', async () => {
  const a = await t.propose('twin.one', 'Aurora release day is Thursday every week.');
  const b = await t.propose('twin.two', 'Aurora release day is Thursday every week.');
  await t.propose('twin.one', 'Aurora release day is Friday every week.');

  const model = await inboxModel(t.db, owner, { collection: 'shared' });
  const itemA = model.items.find(i => i.id === a.proposal_id);
  assert.ok(itemA?.already_waiting?.some(tw => tw.proposal_id === b.proposal_id));
  assert.ok(!itemA.already_waiting.some(tw => tw.proposal_id === a.proposal_id), 'excludes itself');
  for (const item of model.items) {
    const expected = await waitingTwins(t.db, owner.owner_id, item.collection, item.command, { excludeProposalId: item.id });
    assert.deepEqual(item.already_waiting ?? [], expected);
  }

  const en = await (await t.get('/inbox')).text();
  const it = await (await getIt('/inbox')).text();
  assert.match(en, /Similar proposal waiting:/);
  assert.match(it, /Proposta simile in attesa:/);

  const anchorMatch = new RegExp(`<a href="#(p-${b.proposal_id}-h)">twin\\.two</a>`).exec(en);
  assert.ok(anchorMatch, 'expected anchor link to twin.two');
  assert.ok(en.includes(`id="${anchorMatch[1]}"`), 'anchor target must exist in page');

  // When twin is not in rendered list, render plain text without anchor link.
  const routes = new Map();
  inbox.mount({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, {
    language: 'en', csrf: 'csrf-tok', presenceOnly: false, db: t.db, errors,
    principal: async () => ownerPrincipal({ collections: ['shared'] }),
    readModel: {
      inboxModel: async () => ({
        collections: ['shared'],
        items: [{
          id: 'p_only', collection: 'shared', digest: 'a'.repeat(64), creator: 'connection:test',
          created_at_ms: Date.now(), expires_at_ms: Date.now() + 60000, problem: null, current: null, suggestions: null,
          command: { fact_id: 'solo.f', operation: 'put', expected_version: 0, content: 'Solo', source: 's', valid_from: '2026-01-01T00:00:00Z' },
          already_waiting: [{ proposal_id: 'not_rendered', fact_id: 'missing.twin', relation: 'identical' }]
        }]
      })
    },
    render: (opts, init = {}) => ({ ...opts, status: init.status ?? 200 })
  });
  const soloPage = await routes.get('GET /inbox')({ url: new URL(`${ORIGIN}/inbox`) });
  assert.match(soloPage.body, /Similar proposal waiting: missing\.twin/);
  assert.doesNotMatch(soloPage.body, /#p-not_rendered-h/);
});

test('GET /inbox writes nothing (SQLite total_changes unchanged)', async () => {
  const first = await t.propose('ro.one', 'Read-only check fact.');
  await t.post('/inbox/reject', { collection: 'shared', proposal_id: first.proposal_id, reason: 'Old decision' });
  await t.propose('ro.one', 'Read-only check fact.');
  await t.propose('ro.two', 'Read-only check fact.');

  const changesBefore = (await t.db.prepare('SELECT total_changes() AS n').first()).n;
  const res = await t.get('/inbox');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /You rejected this same text/);
  assert.match(html, /Similar proposal waiting:/);
  const changesAfter = (await t.db.prepare('SELECT total_changes() AS n').first()).n;
  assert.equal(changesAfter, changesBefore);
});

test('inboxModel omits previously_rejected and already_waiting when lookup fails', async () => {
  const p = await t.propose('err.lookup', 'Fact content');
  const failingDb = new Proxy(t.db, {
    get(target, prop) {
      if (prop === 'prepare') return sql => {
        if (sql.includes('memory_local_proposal_outcomes')) {
          return { bind: () => ({ first: async () => { throw new Error('boom'); }, all: async () => { throw new Error('boom'); } }) };
        }
        return target.prepare(sql);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const model = await inboxModel(failingDb, owner, { collection: 'shared' });
  const item = model.items.find(i => i.id === p.proposal_id);
  assert.ok(item);
  assert.equal('previously_rejected' in item, false);
  assert.equal('already_waiting' in item, false);
});

test('web-review supports optional reject reason, shows prior rejection escaped, and handles INVALID_REASON', async () => {
  const app = createLocalReviewApp(t.db, { origin: ORIGIN, collections: ['shared'] });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];

  const p1 = await t.propose('wr.fact', 'Web review fictional fact');
  const get1 = await (await app(new Request(`${ORIGIN}/`, { headers: { cookie } }))).text();
  const csrf = hiddenVal(get1, 'csrf');
  assert.match(get1, new RegExp(`<input type="text" id="p-${p1.proposal_id}-reason" name="reason" maxlength="${MAX_REASON}"`));
  assert.match(get1, /Optional\. Assistants connected to this collection can read it\./);

  // Overlong reason redirects with clear message and leaves proposal waiting.
  const bad = await app(new Request(`${ORIGIN}/reject`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, collection: 'shared', proposal_id: p1.proposal_id, reason: 'x'.repeat(MAX_REASON + 1) }).toString()
  }));
  assert.equal(bad.status, 303);
  assert.match(location(bad).searchParams.get('msg') ?? '', /300 characters or fewer/);
  assert.equal((await t.db.prepare('SELECT status FROM memory_proposals WHERE id=?').bind(p1.proposal_id).first())?.status, 'pending');

  // Reject with HTML reason.
  const ok = await app(new Request(`${ORIGIN}/reject`, {
    method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, collection: 'shared', proposal_id: p1.proposal_id, reason: 'Bad <img src=x onerror=1>' }).toString()
  }));
  assert.equal(ok.status, 303);
  assert.equal(location(ok).searchParams.get('msg'), 'rejected');
  const recorded = await proposalOutcome(t.db, owner.owner_id, 'shared', p1.proposal_id);
  assert.equal(recorded?.reason, 'Bad <img src=x onerror=1>');

  // Re-propose same text and check escaped prior-rejection notice.
  await t.propose('wr.fact.again', 'Web review fictional fact');
  const get2 = await (await app(new Request(`${ORIGIN}/`, { headers: { cookie } }))).text();
  assert.doesNotMatch(get2, /<img src=x onerror=1>/);
  assert.match(get2, /You rejected this same text on <time datetime="/);
  assert.match(get2, /Reason: Bad &#60;img src=x onerror=1&#62;/);
});

test('submitting the edit form without changes saves the original proposal and shows the approved notice in EN and IT', async () => {
  const enProp = await t.propose('edit.same.en', 'Unchanged English wording.');
  const enRes = await t.post('/inbox/edit', {
    collection: 'shared', proposal_id: enProp.proposal_id, expected_digest: enProp.digest, content: 'Unchanged English wording.'
  });
  assert.equal(enRes.status, 303);
  const enLoc = location(enRes);
  assert.equal(enLoc.searchParams.get('notice'), 'approved');
  const enPage = await (await t.get(enLoc.pathname + enLoc.search)).text();
  assert.match(enPage, /Proposal approved and saved\./);
  assert.doesNotMatch(enPage, /Edited text saved\./);

  const itProp = await t.propose('edit.same.it', 'Testo italiano invariato.');
  const itRes = await postIt('/inbox/edit', {
    collection: 'shared', proposal_id: itProp.proposal_id, expected_digest: itProp.digest, content: 'Testo italiano invariato.'
  });
  assert.equal(itRes.status, 303);
  const itLoc = location(itRes);
  assert.equal(itLoc.searchParams.get('notice'), 'approved');
  const itPage = await (await getIt(itLoc.pathname + itLoc.search)).text();
  assert.match(itPage, /Proposta approvata e salvata\./);
  assert.doesNotMatch(itPage, /Testo modificato salvato\./);

  // Both saves kept the original proposals with no edit outcome recorded.
  assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_proposals').first()).n, 2);
  assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes').first()).n, 0);
  const enFact = await t.call('get_fact', { collection: 'shared', id: 'edit.same.en' });
  const itFact = await t.call('get_fact', { collection: 'shared', id: 'edit.same.it' });
  assert.equal(enFact.actor, 'connection:studio-test');
  assert.equal(itFact.actor, 'connection:studio-test');
});

// What a browser submits for an untouched textarea: the parser drops one leading line break, the submit uses CRLF.
const submittedTextarea = html => /<textarea[^>]*name="content"[^>]*>([\s\S]*?)<\/textarea>/.exec(html)[1]
  .replace(/\r\n?/g, '\n').replace(/^\n/, '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/\n/g, '\r\n');

const UNTOUCHED = ['Line one.\r\nLine two.', 'Old mac one.\rOld mac two.', 'Ends with a newline.\n', '\n  Padded on both sides.  \n\n'];

const storedContent = async (db, id) => JSON.parse((await db.prepare('SELECT payload_json FROM memory_versions WHERE fact_id=? ORDER BY version DESC LIMIT 1').bind(id).first()).payload_json).content;
const outcomeCount = async db => (await db.prepare('SELECT COUNT(*) AS n FROM memory_local_proposal_outcomes').first()).n;

async function assertSavedAsProposed(id, proposalId, content) {
  assert.equal(await storedContent(t.db, id), content);
  assert.equal((await t.db.prepare('SELECT proposal_id FROM memory_receipts WHERE fact_id=?').bind(id).first()).proposal_id, proposalId);
  assert.equal(await outcomeCount(t.db), 0);
}

test('Studio: saving an untouched Edit form approves the original bytes and records no edit', async () => {
  for (const [i, content] of UNTOUCHED.entries()) {
    const id = `loop.untouched-${i}`;
    const p = await t.propose(id, content);
    const html = await (await t.get('/inbox')).text();
    const res = await t.post('/inbox/edit', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, content: submittedTextarea(html) });
    assert.equal(res.status, 303);
    assert.equal(location(res).searchParams.get('notice'), 'approved', JSON.stringify(content));
    await assertSavedAsProposed(id, p.proposal_id, content);
  }
});

test('review --web: saving an untouched Edit form approves the original bytes and records no edit', async () => {
  const app = createLocalReviewApp(t.db, { origin: ORIGIN, explicitCollections: ['shared'] });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const page = async () => (await app(new Request(`${ORIGIN}/`, { headers: { cookie } }))).text();
  const edit = fields => app(new Request(`${ORIGIN}/edit`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }));
  for (const [i, content] of UNTOUCHED.entries()) {
    const id = `loop.web-untouched-${i}`;
    const p = await t.propose(id, content);
    const html = await page();
    const res = await edit({ csrf: hiddenVal(html, 'csrf'), collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, content: submittedTextarea(html) });
    assert.equal(new URL(res.headers.get('location'), ORIGIN).searchParams.get('msg'), 'saved', JSON.stringify(content));
    await assertSavedAsProposed(id, p.proposal_id, content);
  }
  const p = await t.propose('loop.web-real-edit', 'First line.\r\nSecond line.');
  const html = await page();
  const res = await edit({ csrf: hiddenVal(html, 'csrf'), collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest, content: 'First line.\r\nSecond line, changed.' });
  assert.equal(new URL(res.headers.get('location'), ORIGIN).searchParams.get('msg'), 'edited and saved');
  assert.equal(await storedContent(t.db, 'loop.web-real-edit'), 'First line.\nSecond line, changed.');
  assert.equal((await proposalOutcome(t.db, owner.owner_id, 'shared', p.proposal_id))?.outcome, 'edited');
});

// Inserts waiting proposals with a fixed age order: a higher `at` is newer.
async function waiting(collection, fact_id, content, at) {
  const p = await t.call('propose_fact', { collection, fact_id, operation: 'put', expected_version: 0, content, source: 'fixture' });
  t.db.raw.prepare('UPDATE memory_proposals SET created_at_ms=? WHERE id=?').run(Date.now() - 1_000_000 + at, p.proposal_id);
  return p.proposal_id;
}

async function assertInboxMatchesSignal() {
  for (const collection of [undefined, 'shared', 'aurora']) {
    const { items } = await inboxModel(t.db, owner, { collection });
    assert.ok(items.length);
    for (const item of items) {
      const expected = await waitingTwins(t.db, owner.owner_id, item.collection, item.command, { excludeProposalId: item.id });
      assert.deepEqual(item.already_waiting ?? [], expected, `${collection ?? 'all'}: ${item.collection}/${item.command.fact_id}`);
    }
  }
}

const filler = i => `Fictional filler ${i.toString(36)}q${(i * 7919).toString(36)}z.`;

for (const total of [250, 420]) {
  test(`Inbox and assistant signal agree with ${total} waiting proposals in one collection`, async () => {
    const sentence = 'Kestrel deploy window opens every Tuesday morning.';
    // Twins at: the oldest row, around the newest-200/201 boundary, and the newest row.
    const twinsAt = new Set([0, total - 202, total - 201, total - 200, total - 100, total - 1]);
    for (let i = 0; i < total; i++) await waiting('shared', `many.${i}`, twinsAt.has(i) ? sentence : filler(i), i);
    for (let i = 0; i < 3; i++) await waiting('aurora', `other.${i}`, sentence, i);
    // A shown row whose only same-ID peers are one inside and one outside the newest 200.
    await waiting('shared', 'many.1', 'Unrelated newer wording for one ID.', total);
    await assertInboxMatchesSignal();
  });
}

/** The owner-approval contract end to end: clients speak MCP JSON-RPC, the owner uses the review-page functions. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalD1, writer, reviewer } from './testkit.mjs';
import { approveAndWrite, approveProposal, MemoryError } from '../../src/memory/ledger.mjs';
import { discardProposal } from '../../src/memory/retention.mjs';
import { mcpClient } from './mcp-client.mjs';

const V1 = 'The fictional Aurora delivery is due on 17 November.';
const V2 = 'The fictional Aurora delivery moved to 24 November.';
let db, a, b;
const put = (content, expected_version = 0, fact_id = 'deadline.aurora') => ({ collection: 'shared', fact_id, operation: 'put', expected_version, content, source: 'fictional planning call' });
// What the review page's Approve button does: approve the exact digest the owner saw, then write it.
const approve = (...proposals) => approveAndWrite(db, reviewer, { collection: 'shared', items: proposals.map(p => ({ proposal_id: p.proposal_id, expected_digest: p.digest })) });
const allText = () => JSON.stringify(['memory_proposals', 'memory_approvals', 'memory_facts', 'memory_versions'].map(t => db.raw.prepare(`SELECT * FROM ${t}`).all()));
beforeEach(async () => {
  db = await new LocalD1().init();
  a = mcpClient({ db, principal: writer('owner-demo', 'client-a') }); b = mcpClient({ db, principal: writer('owner-demo', 'client-b') });
});
afterEach(() => db.close());

test('proposal: nothing is memory until the owner approves; every client still reads zero facts', async () => {
  const p = await a.call('propose_fact', put(V1));
  assert.equal(p.status, 'pending'); assert.equal(p.review_url, `https://memory.example/review?p=${p.proposal_id}`); assert.match(p.next_step, /owner/);
  assert.deepEqual((await b.call('list_facts', { collection: 'shared' })).facts, []);
  assert.deepEqual((await b.call('search_facts', { collection: 'shared', query: 'Aurora delivery' })).candidates, []);
  assert.equal((await b.call('get_fact', { collection: 'shared', id: 'deadline.aurora' })).error, 'NOT_FOUND');
  const early = await a.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(early.error, 'APPROVAL_REQUIRED'); assert.match(early.hint, /owner/);
  // Retrying the same proposal returns the same pending proposal instead of a second one.
  assert.equal((await a.call('propose_fact', put(V1))).proposal_id, p.proposal_id);
  // Positive control: the same reads find it once the owner approves.
  await approve(p);
  assert.deepEqual((await b.call('search_facts', { collection: 'shared', query: 'Aurora delivery' })).candidates.map(c => c.id), ['deadline.aurora']);
  assert.equal((await b.call('list_facts', { collection: 'shared' })).facts.length, 1);
});

test('approval: approving saves the fact; put_fact confirms it and another client reads version 1 with its source', async () => {
  const p = await a.call('propose_fact', put(V1));
  assert.deepEqual((await approve(p)).written, [p.proposal_id]);
  const confirmed = await a.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(confirmed.status, 'stored'); assert.equal(confirmed.committed_version, 1);
  const fact = await b.call('get_fact', { collection: 'shared', id: 'deadline.aurora' });
  assert.equal(fact.version, 1); assert.equal(fact.content, V1); assert.equal(fact.source, 'fictional planning call'); assert.equal(fact.actor, 'client-a');
  assert.deepEqual((await b.call('search_facts', { collection: 'shared', query: 'Aurora delivery' })).candidates.map(c => [c.id, c.version]), [['deadline.aurora', 1]]);
});

test('rejection: a discarded proposal leaves no text behind and can never be approved or committed', async () => {
  const p = await a.call('propose_fact', put(V1));
  assert.ok(allText().includes(V1));
  assert.deepEqual(await discardProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id }), { status: 'discarded', proposal_id: p.proposal_id });
  assert.ok(!allText().includes(V1));
  assert.deepEqual((await approve(p)).skipped, [p.proposal_id]);
  await assert.rejects(approveProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest }), e => e instanceof MemoryError && e.code === 'NOT_FOUND');
  assert.equal((await a.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id })).error, 'NOT_FOUND');
  assert.deepEqual((await b.call('list_facts', { collection: 'shared' })).facts, []);
  await assert.rejects(discardProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id }), e => e.code === 'PROPOSAL_UNAVAILABLE');
});

test('correction: version 2 replaces version 1 in reads and search; version 1 stays readable as history', async () => {
  await approve(await a.call('propose_fact', put(V1)));
  const fix = await b.call('propose_fact', put(V2, 1));
  assert.equal((await a.call('get_fact', { collection: 'shared', id: 'deadline.aurora' })).content, V1, 'pending correction changes nothing');
  await approve(fix);
  const now = await a.call('get_fact', { collection: 'shared', id: 'deadline.aurora' });
  assert.equal(now.version, 2); assert.equal(now.content, V2); assert.equal(now.actor, 'client-b');
  const old = await a.call('get_fact', { collection: 'shared', id: 'deadline.aurora', version: 1 });
  assert.equal(old.content, V1); assert.equal(old.historical, true); assert.equal(old.current_version, 2);
  const found = (await a.call('search_facts', { collection: 'shared', query: 'Aurora delivery November' })).candidates;
  assert.deepEqual(found.map(c => [c.id, c.version]), [['deadline.aurora', 2]]); assert.ok(!JSON.stringify(found).includes('17 November'));
});

test('version conflict: two corrections from version 1, both approved, only the first is written', async () => {
  await approve(await a.call('propose_fact', put(V1)));
  const first = await a.call('propose_fact', put(V2, 1)), second = await b.call('propose_fact', put('The fictional Aurora delivery moved to 1 December.', 1));
  // Both can share a millisecond; the earlier proposal is the one written, so make "earlier" unambiguous.
  db.raw.prepare('UPDATE memory_proposals SET created_at_ms=created_at_ms+1 WHERE id=?').run(second.proposal_id);
  const outcome = await approve(first, second);
  assert.deepEqual(outcome.written, [first.proposal_id]); assert.deepEqual(outcome.approved_not_written, [second.proposal_id]);
  const stale = await b.call('put_fact', { collection: 'shared', proposal_id: second.proposal_id });
  assert.equal(stale.error, 'VERSION_CONFLICT'); assert.match(stale.hint, /get_fact/);
  assert.equal((await b.call('get_fact', { collection: 'shared', id: 'deadline.aurora' })).content, V2, 'the stale write changed nothing');
  // The losing client follows the hint: read the current version, propose again from it, wait for the owner.
  const retry = await b.call('propose_fact', put('The fictional Aurora delivery moved to 1 December.', 2));
  assert.deepEqual((await approve(retry)).written, [retry.proposal_id]);
  const final = await a.call('get_fact', { collection: 'shared', id: 'deadline.aurora' });
  assert.equal(final.version, 3); assert.match(final.content, /1 December/);
});

test('expired proposals and deletions follow the same owner gate', async () => {
  const late = await a.call('propose_fact', put(V1, 0, 'late.note'));
  db.raw.exec('UPDATE memory_proposals SET expires_at_ms=0');
  assert.deepEqual((await approve(late)).skipped, [late.proposal_id]);
  assert.equal((await b.call('get_fact', { collection: 'shared', id: 'late.note' })).error, 'NOT_FOUND');

  await approve(await a.call('propose_fact', put(V1)));
  const removal = await a.call('propose_fact', { collection: 'shared', fact_id: 'deadline.aurora', operation: 'delete', expected_version: 1 });
  const early = await b.call('delete_fact', { collection: 'shared', proposal_id: removal.proposal_id });
  assert.equal(early.error, 'APPROVAL_REQUIRED');
  const retained = await b.call('get_fact', { collection: 'shared', id: 'deadline.aurora' });
  assert.equal(retained.version, 1);
  assert.equal(retained.content, V1);
  await approve(removal);
  assert.equal((await b.call('delete_fact', { collection: 'shared', proposal_id: removal.proposal_id })).status, 'deleted');
  assert.equal((await b.call('get_fact', { collection: 'shared', id: 'deadline.aurora' })).error, 'NOT_FOUND');
  assert.deepEqual((await b.call('search_facts', { collection: 'shared', query: 'Aurora delivery' })).candidates, []);
  const reuse = await a.call('propose_fact', put(V2, 2));
  await approve(reuse);
  assert.equal((await a.call('put_fact', { collection: 'shared', proposal_id: reuse.proposal_id })).error, 'DELETED_ID');
});

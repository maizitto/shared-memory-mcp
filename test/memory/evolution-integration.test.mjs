/** 0.9 integration: evidence links/witnesses, drift in diagnoseCollection, dependency-aware context, bitemporal MCP reads, calibrated abstention. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LocalD1, writer, reviewer } from './testkit.mjs';
import { mcpClient } from './mcp-client.mjs';
import { proposeFact, approveProposal, commitProposal, currentRows } from '../../src/memory/ledger.mjs';
import { diagnoseCollection } from '../../src/memory/living.mjs';
import { buildMemoryContext } from '../../src/memory/context.mjs';
import { TOOLS, HINTS } from '../../src/memory/mcp.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { RETENTION_SCHEMA } from '../../src/memory/retention.mjs';
import { applyAbstentionGate, calibrateAbstentionPolicy, normalizeAbstentionPolicy, DEFAULT_ABSTENTION_POLICY } from '../../src/memory/abstention.mjs';
import { build } from '../../evals/retrieval/harness.mjs';
import { localSearch } from './testkit.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const OWNER = writer().owner_id;
const owner = { ...writer(), scopes: ['memory:read', 'memory:write', 'memory:approve'] };
let db, client;
beforeEach(async () => {
  db = await new LocalD1().init();
  for (const sql of RETENTION_SCHEMA) await db.prepare(sql).run(); // memory_purges, read by bitemporal queries
  client = mcpClient({ db, principal: owner }); });
afterEach(() => db.close());

/** propose_fact -> approval -> put_fact over MCP; returns the stored fact. */
async function store(fields) {
  const p = await client.call('propose_fact', { collection: 'shared', operation: 'put', expected_version: 0, source: 'fictional test', observed_at: '2025-01-01', valid_from: '2025-01-01', ...fields });
  assert.equal(p.error, undefined, JSON.stringify(p));
  await approveProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
  const stored = await client.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id });
  assert.equal(stored.status, 'stored', JSON.stringify(stored));
  return { proposal: p, fact: stored.fact };
}
const setRecorded = (id, version, ms) => db.prepare('UPDATE memory_versions SET recorded_at_ms=? WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?').bind(ms, OWNER, 'shared', id, version).run();

test('the 7 tools stay exactly as in 0.8.0 and the new options are optional schema properties', () => {
  assert.deepEqual(TOOLS.map(t => t.name), ['propose_fact', 'put_fact', 'delete_fact', 'get_fact', 'list_facts', 'get_memory_changes', 'search_facts']);
  const props = name => TOOLS.find(t => t.name === name).inputSchema;
  assert.ok(props('propose_fact').properties.links && props('propose_fact').properties.witnesses);
  assert.ok(!props('propose_fact').required.includes('links') && !props('propose_fact').required.includes('witnesses'));
  for (const name of ['get_fact', 'list_facts']) assert.ok(props(name).properties.valid_at && props(name).properties.recorded_at && !props(name).required.includes('valid_at'));
  for (const code of ['INVALID_LINKS', 'INVALID_WITNESSES', 'TAMPERED_RECORD']) assert.ok(HINTS[code].length > 30);
});

test('a proposal without links or witnesses keeps the exact 0.8.0 payload and digest', async () => {
  const request = { collection: 'shared', request_id: 'legacy-1', fact_id: 'legacy.fact', operation: 'put', expected_version: 0, content: 'The lighthouse log is kept in the north drawer.',
    source: 'fictional test', observed_at: '2025-01-01', valid_from: '2025-01-01' };
  const p = await client.call('propose_fact', request);
  // Digest computed by hand with the 0.8.0 key order: any extra key in the payload would change it.
  const legacy = { collection: 'shared', request_id: 'legacy-1', fact_id: 'legacy.fact', operation: 'put', expected_version: 0, content: request.content, source: 'fictional test',
    observed_at: '2025-01-01T00:00:00.000Z', valid_from: '2025-01-01T00:00:00.000Z', expires_at: null };
  assert.equal(p.digest, sha256(JSON.stringify({ owner_id: OWNER, ...legacy })));
  assert.deepEqual(p.command, legacy);
  assert.ok(!('links' in p.command) && !('witnesses' in p.command));
  // Auto request ids derive from the same inputs as before: retrying is the same proposal.
  const { request_id, ...auto } = request;
  const first = await client.call('propose_fact', { ...auto, fact_id: 'legacy.auto' }), second = await client.call('propose_fact', { ...auto, fact_id: 'legacy.auto' });
  assert.equal(first.proposal_id, second.proposal_id);
  assert.match(first.command.request_id, /^auto-[0-9a-f]{32}$/);
  assert.equal(first.command.request_id, `auto-${sha256(JSON.stringify(['shared', 'legacy.auto', 'put', 0, request.content])).slice(0, 32)}`);
  // A stored legacy fact exposes neither key.
  const { fact } = await store({ request_id: 'legacy-2', fact_id: 'legacy.view', content: 'The canteen opens at noon.' });
  assert.ok(!('links' in fact) && !('witnesses' in fact));
  assert.ok(!('links' in (await client.call('get_fact', { collection: 'shared', id: 'legacy.view' }))));
});

test('links and witnesses travel through propose, approval, get_fact and list_facts, and bind the digest', async () => {
  await store({ request_id: 'base-1', fact_id: 'infra.base', content: 'The relay uses channel nine.' });
  const evidence = { links: [{ type: 'depends_on', target_id: 'infra.base' }, { type: 'scoped_to', target_id: 'infra.base' }],
    witnesses: [{ kind: 'fact_version', fact_id: 'infra.base', version: 1 }, { kind: 'file_exists', path: './config/relay.json' }] };
  const plain = await client.call('propose_fact', { collection: 'shared', request_id: 'plain', fact_id: 'infra.rule', operation: 'put', expected_version: 0, content: 'Relays follow the base rule.', source: 'fictional test', observed_at: '2025-01-01' });
  const rich = await client.call('propose_fact', { collection: 'shared', request_id: 'rich', fact_id: 'infra.rule', operation: 'put', expected_version: 0, content: 'Relays follow the base rule.', source: 'fictional test', observed_at: '2025-01-01', ...evidence });
  assert.notEqual(plain.digest, rich.digest, 'evidence is part of what the owner approves');
  assert.deepEqual(rich.command.links, [{ target_id: 'infra.base', type: 'depends_on' }, { target_id: 'infra.base', type: 'scoped_to' }]);
  assert.deepEqual(rich.command.witnesses[1], { kind: 'file_exists', path: 'config/relay.json' });
  await approveProposal(db, reviewer, { collection: 'shared', proposal_id: rich.proposal_id, expected_digest: rich.digest });
  assert.equal((await client.call('put_fact', { collection: 'shared', proposal_id: rich.proposal_id })).status, 'stored');
  const got = await client.call('get_fact', { collection: 'shared', id: 'infra.rule' });
  assert.deepEqual(got.links, rich.command.links);
  assert.deepEqual(got.witnesses, rich.command.witnesses);
  const listed = await client.call('list_facts', { collection: 'shared' });
  assert.deepEqual(listed.facts.find(f => f.id === 'infra.rule').links, rich.command.links);
  assert.ok(!('links' in listed.facts.find(f => f.id === 'infra.base')));
  // The idempotency key is bound to the evidence too: same request_id with other links is a conflict, not a silent overwrite.
  const conflict = await client.call('propose_fact', { collection: 'shared', request_id: 'rich', fact_id: 'infra.rule', operation: 'put', expected_version: 0, content: 'Relays follow the base rule.', source: 'fictional test', observed_at: '2025-01-01' });
  assert.equal(conflict.error, 'IDEMPOTENCY_CONFLICT');
});

test('invalid evidence is refused with a hinted error, and deletes cannot carry it', async () => {
  const base = { collection: 'shared', fact_id: 'bad.evidence', operation: 'put', expected_version: 0, content: 'Some text.', source: 'fictional test' };
  const badLinks = await client.call('propose_fact', { ...base, links: [{ target_id: 'x', type: 'owns' }] });
  assert.equal(badLinks.error, 'INVALID_LINKS'); assert.equal(badLinks.hint, HINTS.INVALID_LINKS);
  const badWitness = await client.call('propose_fact', { ...base, witnesses: [{ kind: 'file_exists', path: '/etc/passwd' }] });
  assert.equal(badWitness.error, 'INVALID_WITNESSES'); assert.equal(badWitness.hint, HINTS.INVALID_WITNESSES);
  assert.equal((await client.call('propose_fact', { ...base, links: [{ target_id: 'a', type: 'depends_on' }, { target_id: 'a', type: 'depends_on' }] })).error, 'INVALID_LINKS');
  for (const extra of [{ links: [] }, { witnesses: [] }]) {
    assert.equal((await client.call('propose_fact', { collection: 'shared', fact_id: 'bad.evidence', operation: 'delete', expected_version: 1, ...extra })).error, 'INVALID_ARGUMENTS');
  }
});

test('diagnoseCollection reports dependency drift, active supersedes and explicit contradictions only when evidence exists', async () => {
  const legacyRows = async () => currentRows(db, OWNER, 'shared');
  await store({ request_id: 'l1', fact_id: 'plain.one', content: 'The kiln schedule is posted on the door.' });
  const legacy = diagnoseCollection('shared', await legacyRows());
  assert.ok(!('evidence' in legacy));
  assert.deepEqual(Object.keys(legacy.summary), ['duplicates', 'possible_conflicts', 'expired', 'expiring_soon', 'not_yet_valid', 'possibly_stale']);

  await store({ request_id: 'b1', fact_id: 'rule.base', content: 'Glaze batches are mixed on Mondays.' });
  await store({ request_id: 'd1', fact_id: 'rule.derived', content: 'Tuesday firing follows the Monday mix.',
    links: [{ type: 'depends_on', target_id: 'rule.base' }, { type: 'depends_on', target_id: 'rule.ghost' }],
    witnesses: [{ kind: 'fact_version', fact_id: 'rule.base', version: 1 }] });
  await store({ request_id: 'n1', fact_id: 'rule.newer', content: 'Wednesday has the new glaze workflow.', links: [{ type: 'supersedes', target_id: 'rule.base' }, { type: 'contradicts', target_id: 'plain.one' }] });
  // rule.base changes: the witness on version 1 now drifts.
  const p = await client.call('propose_fact', { collection: 'shared', request_id: 'b2', fact_id: 'rule.base', operation: 'put', expected_version: 1, content: 'Glaze batches are mixed on Thursdays.', source: 'fictional test', observed_at: '2025-02-01', valid_from: '2025-02-01' });
  await approveProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
  await client.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id });

  const report = diagnoseCollection('shared', await legacyRows(), { now: Date.parse('2025-03-01') });
  const drift = report.evidence.dependency_drift;
  assert.deepEqual(drift.map(d => [d.fact_id, d.kind, d.target_id, d.reason]),
    [['rule.derived', 'depends_on', 'rule.ghost', 'missing'], ['rule.derived', 'fact_version', 'rule.base', 'version_changed']]);
  assert.deepEqual(report.evidence.superseded_active.map(x => [x.fact_id, x.target_id]), [['rule.newer', 'rule.base']]);
  assert.deepEqual(report.evidence.explicit_contradictions.map(x => [x.fact_id, x.target_id]), [['rule.newer', 'plain.one']]);
  assert.equal(report.summary.dependency_drift, 2);
  assert.equal(report.summary.superseded_active, 1);
  assert.equal(report.summary.explicit_contradictions, 1);
  assert.equal(report.summary.duplicates, 0, 'legacy summary fields stay');
});

const ids = text => JSON.parse(/<shared_memory_data[^>]*>\n([\s\S]*)\n<\/shared_memory_data>/.exec(text)[1].replaceAll('\\u003c', '<').replaceAll('\\u003e', '>')).map(f => f.id);

test('buildMemoryContext resolves depends_on transitively, dependencies first, with cycles and budget handled', async () => {
  await store({ request_id: 'z', fact_id: 'z.base', content: 'Quartz grinding always happens outdoors.' });
  await store({ request_id: 'm', fact_id: 'm.mid', content: 'Pigment sorting follows the outdoor rule.', links: [{ type: 'depends_on', target_id: 'z.base' }] });
  await store({ request_id: 'a', fact_id: 'a.top', content: 'Telescope calibration starts after pigment sorting.', links: [{ type: 'depends_on', target_id: 'm.mid' }] });
  await store({ request_id: 'p', fact_id: 'p.one', content: 'Zephyr bookings need the cycle partner.', links: [{ type: 'depends_on', target_id: 'q.two' }] });
  await store({ request_id: 'q', fact_id: 'q.two', content: 'Mistral bookings need the first partner.', links: [{ type: 'depends_on', target_id: 'p.one' }] });
  const ctx = { db, principal: owner, defaultSearchMode: 'lexical' };

  const out = await buildMemoryContext(ctx, { collection: 'shared', topic: 'telescope calibration' });
  assert.deepEqual(ids(out.text), ['z.base', 'm.mid', 'a.top']);
  const budgeted = await buildMemoryContext(ctx, { collection: 'shared', topic: 'telescope calibration', budget: 2000 });
  assert.deepEqual(budgeted.stats.included, ['z.base', 'm.mid', 'a.top']);
  assert.deepEqual(budgeted.stats.dependencies_added, ['m.mid', 'z.base']);
  assert.deepEqual(budgeted.stats.missing_dependencies, []);
  assert.deepEqual(budgeted.stats.cycles, []);
  assert.equal(budgeted.stats.candidates, 1);
  assert.ok(budgeted.stats.within_budget);

  const cyclic = await buildMemoryContext(ctx, { collection: 'shared', topic: 'zephyr bookings', budget: 2000 });
  assert.deepEqual(cyclic.stats.cycles, [['p.one', 'q.two', 'p.one']]);
  assert.deepEqual([...cyclic.stats.included].sort(), ['p.one', 'q.two']);

  // A budget that cannot hold the dependency chain omits facts whole and never exceeds the estimate.
  await store({ request_id: 'big', fact_id: 'big.base', content: `Archive ${'ledger '.repeat(500)}`, source: 'fictional test' });
  await store({ request_id: 'bigtop', fact_id: 'big.top', content: 'Archive summary depends on the ledger.', links: [{ type: 'depends_on', target_id: 'big.base' }] });
  const tight = await buildMemoryContext(ctx, { collection: 'shared', topic: 'archive summary', budget: 300 });
  assert.deepEqual(tight.stats.omitted_for_budget, ['big.base']);
  assert.deepEqual(tight.stats.omitted_dependencies, ['big.base']); // M07: a required dependency lost to the budget is declared
  assert.match(tight.text, /Required dependencies omitted for budget: 1/);
  assert.deepEqual(tight.stats.included, ['big.top']);
  assert.ok(tight.stats.within_budget && tight.stats.estimated_tokens <= 300);
});

test('without depends_on the context text and stats are the 0.8.0 ones', async () => {
  await store({ request_id: 'o1', fact_id: 'only.one', content: 'The garden gate sticks in rain.', links: [{ type: 'scoped_to', target_id: 'only.one' }] });
  await store({ request_id: 'o2', fact_id: 'only.two', content: 'The shed key hangs by the door.' });
  const out = await buildMemoryContext({ db, principal: owner }, { collection: 'shared', budget: 2000 });
  assert.deepEqual(Object.keys(out.stats), ['budget', 'estimated_tokens', 'within_budget', 'candidates', 'included', 'omitted_for_budget', 'deduplicated']);
  assert.deepEqual(ids(out.text), ['only.one', 'only.two']);
});

test('get_fact and list_facts answer bitemporal questions through JSON-RPC', async () => {
  const T1 = Date.UTC(2025, 0, 1), T2 = Date.UTC(2025, 0, 10);
  await store({ request_id: 'v1', fact_id: 'plan.meeting', content: 'The planning meeting is on Mondays.', valid_from: '2024-12-01' });
  await setRecorded('plan.meeting', 1, T1);
  const p = await client.call('propose_fact', { collection: 'shared', request_id: 'v2', fact_id: 'plan.meeting', operation: 'put', expected_version: 1, content: 'The planning meeting moved to Fridays.', source: 'fictional test', observed_at: '2025-01-10', valid_from: '2024-12-01' });
  await approveProposal(db, reviewer, { collection: 'shared', proposal_id: p.proposal_id, expected_digest: p.digest });
  await client.call('put_fact', { collection: 'shared', proposal_id: p.proposal_id });
  await setRecorded('plan.meeting', 2, T2);

  const then = await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', valid_at: '2025-01-05', recorded_at: '2025-01-05T00:00:00Z' });
  assert.equal(then.error, undefined, JSON.stringify(then));
  assert.equal(then.version, 1); assert.match(then.content, /Mondays/);
  assert.deepEqual(then.as_of, { valid_at: '2025-01-05T00:00:00.000Z', recorded_at: '2025-01-05T00:00:00.000Z' });
  const now = await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', valid_at: '2025-01-15' });
  assert.equal(now.version, 2); assert.match(now.content, /Fridays/); assert.equal(now.current_version, 2);
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', valid_at: '2024-11-01' })).error, 'NOT_CURRENT');
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', valid_at: '2025-01-05', recorded_at: '2024-12-31' })).error, 'NOT_FOUND');
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', valid_at: 'last tuesday' })).error, 'INVALID_TIME');

  const listedThen = await client.call('list_facts', { collection: 'shared', valid_at: '2025-01-05', recorded_at: '2025-01-05' });
  assert.deepEqual(listedThen.facts.map(f => [f.id, f.version]), [['plan.meeting', 1]]);
  assert.equal(listedThen.as_of.recorded_at, '2025-01-05T00:00:00.000Z');
  assert.deepEqual((await client.call('list_facts', { collection: 'shared', valid_at: '2025-01-15' })).facts.map(f => f.version), [2]);

  // Refusals: a version and valid_at together, and recorded_at without valid_at.
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', version: 1, valid_at: '2025-01-05' })).error, 'INVALID_ARGUMENTS');
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', recorded_at: '2025-01-05' })).error, 'INVALID_ARGUMENTS');
  assert.equal((await client.call('list_facts', { collection: 'shared', recorded_at: '2025-01-05' })).error, 'INVALID_ARGUMENTS');
  // Without the new options the reads are the live ones.
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting' })).version, 2);
  assert.equal((await client.call('get_fact', { collection: 'shared', id: 'plan.meeting', version: 1 })).historical, true);
  assert.equal((await client.call('list_facts', { collection: 'shared' })).consistency, 'live');
});

test('applyAbstentionGate: exact IDs pass, floors, flat clusters and lexical support are applied, other modes are untouched', () => {
  const sem = (id, similarity, channels = ['semantic'], content = 'unrelated words') => ({ id, similarity, content, retrieval: { channels } });
  const policy = { hybridFloor: 0.5, semanticOnlyFloor: 0.6, minMargin: 0.05, marginK: 3 };
  // exact_id bypasses every gate, even with a tiny similarity
  const exact = applyAbstentionGate([{ id: 'a.b', similarity: 0.01, retrieval: { channels: ['exact_id', 'semantic'] } }], { query: 'a.b', mode: 'hybrid', policy });
  assert.deepEqual(exact.candidates.map(c => c.id), ['a.b']);
  // semantic-only needs the higher floor; lexical-confirmed uses the base floor
  const floors = applyAbstentionGate([sem('s', 0.55), sem('c', 0.55, ['lexical', 'semantic']), sem('t', 0.9)], { query: 'q', mode: 'hybrid', policy: { ...policy, minMargin: 0 } });
  assert.deepEqual(floors.candidates.map(c => c.id), ['c', 't']);
  assert.deepEqual(floors.reasons, { below_floor: 1 });
  // flat near-miss cluster is withheld; a clear winner is kept
  const flat = applyAbstentionGate([sem('x', 0.66), sem('y', 0.64), sem('z', 0.63)], { query: 'q', mode: 'hybrid', policy });
  assert.deepEqual(flat.candidates, []); assert.ok(flat.abstained); assert.equal(flat.reasons.flat_cluster, 3);
  const clear = applyAbstentionGate([sem('x', 0.9), sem('y', 0.64), sem('z', 0.63)], { query: 'q', mode: 'hybrid', policy });
  assert.deepEqual(clear.candidates.map(c => c.id), ['x', 'y', 'z']);
  const exactInFlat = applyAbstentionGate([{ id: 'e.1', retrieval: { channels: ['exact_id'] } }, sem('y', 0.64), sem('z', 0.63)], { query: 'q', mode: 'hybrid', policy });
  assert.deepEqual(exactInFlat.candidates.map(c => c.id), ['e.1']);
  // lexical support: no shared term needs a high similarity (cross-lingual matches survive)
  const lexical = { ...policy, minMargin: 0, minLexicalOverlap: 1, lexicalWaiverSimilarity: 0.8 };
  const supported = applyAbstentionGate([sem('own', 0.7, ['semantic'], 'harbor crane schedule'), sem('far', 0.7), sem('italian', 0.85)], { query: 'harbor crane', mode: 'semantic', policy: lexical });
  assert.deepEqual(supported.candidates.map(c => c.id), ['own', 'italian']);
  // lexical-only candidates follow lexicalOnly; lexical and exact modes pass through
  const lexOnly = { id: 'l', content: 'text', retrieval: { channels: ['lexical'], lexical_score: 3 } };
  assert.equal(applyAbstentionGate([lexOnly], { query: 'q', mode: 'hybrid', policy }).candidates.length, 1);
  assert.equal(applyAbstentionGate([lexOnly], { query: 'q', mode: 'hybrid', policy: { ...policy, lexicalOnly: 'drop' } }).candidates.length, 0);
  assert.deepEqual(applyAbstentionGate([sem('w', 0.1)], { query: 'q', mode: 'lexical', policy }).candidates.map(c => c.id), ['w']);
  assert.throws(() => normalizeAbstentionPolicy({ hybridFloor: 2 }), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => normalizeAbstentionPolicy({ unknown: 1 }), { code: 'INVALID_ARGUMENTS' });
  assert.equal(normalizeAbstentionPolicy({}).hybridFloor, DEFAULT_ABSTENTION_POLICY.hybridFloor);
});

test('calibrateAbstentionPolicy uses only the rows it is given and keeps development recall', () => {
  const cand = (id, similarity) => ({ id, similarity, content: 'text', retrieval: { channels: ['semantic'] } });
  const rows = [
    { query: 'one', relevant: ['f1'], candidates: [cand('f1', 0.9), cand('f2', 0.5)] },
    { query: 'two', relevant: ['f3'], candidates: [cand('f3', 0.8), cand('f4', 0.55)] },
    { query: 'none a', relevant: [], candidates: [cand('f5', 0.52), cand('f6', 0.51), cand('f7', 0.5)] },
    { query: 'none b', relevant: [], candidates: [cand('f8', 0.58)] },
  ];
  const grid = { hybridFloor: [0.5], semanticOnlyFloor: [0.5, 0.6, 0.7], lexicalOnly: ['keep'], minLexicalOverlap: [0], lexicalWaiverSimilarity: [0.7], minMargin: [0, 0.1], marginK: [3], marginExemptSimilarity: [1] };
  const first = calibrateAbstentionPolicy(rows, grid), again = calibrateAbstentionPolicy(rows, grid);
  assert.deepEqual(first, again, 'deterministic');
  assert.equal(first.development.recall_at_3, 1);
  assert.equal(first.development.abstained, 2);
  assert.equal(first.policy.semanticOnlyFloor, 0.6);
  assert.equal(first.evaluated, 6);
  assert.throws(() => calibrateAbstentionPolicy([], grid), { code: 'INVALID_ARGUMENTS' });
});

test('searchFacts with abstentionPolicy: near-miss filtered, exact IDs kept, lexical fallback untouched, null policy identical', async () => {
  const unit = (x, y, z) => [x, y, z];
  const facts = [['cairn.route', 'The cairn route is closed in winter.', unit(1, 0.05, 0)], ['cairn.hut', 'The cairn hut sleeps twelve people.', unit(0.2, 1, 0.1)],
    ['cairn.gear', 'Bring a headlamp for the cairn descent.', unit(0.1, 0.2, 1)]];
  const queries = { hit: ['Is the cairn route open in winter?', unit(1, 0.1, 0)], near: ['What does the lodge charge for parking?', unit(0.6, 0.55, 0.5)],
    mention: ['What does cairn.hut say about what the lodge charges for parking?', unit(0.6, 0.55, 0.5)] };
  const fixture = { model: 'toy', dimensions: 3, vectors: { ...Object.fromEntries(facts.map(([, content, v]) => [content, v])), ...Object.fromEntries(Object.values(queries).map(([text, v]) => [text, v])) } };
  const search = localSearch(fixture);
  const env = await build(fixture, { facts: facts.map(([id, content]) => ({ id, content })), excluded: [] }, search);
  try {
    const run = (query, extra = {}) => searchFacts(env.db, writer(), { collection: 'shared', query, mode: 'hybrid', limit: 5 },
      { embedding: search.embedding, vectors: search.vectors, minSimilarity: 0.4, ...extra });
    const policy = { hybridFloor: 0.5, semanticOnlyFloor: 0.55, minMargin: 0.1, marginK: 3 };
    // Baseline: the near-miss question returns three weak candidates; with the policy nothing.
    const baseline = await run(queries.near[0]);
    assert.equal(baseline.candidates.length, 3);
    assert.ok(!('abstention' in baseline));
    assert.deepEqual(await run(queries.near[0], { abstentionPolicy: null }), baseline, 'null policy is identical');
    const gated = await run(queries.near[0], { abstentionPolicy: policy });
    assert.deepEqual(gated.candidates, []);
    assert.equal(gated.evidence, 'no_candidates');
    assert.deepEqual(gated.abstention, { applied: true, policy_version: 'abstention-v1', dropped: 3, reasons: { flat_cluster: 3 } });
    // The derived lexical index path abstains identically.
    assert.deepEqual((await run(queries.near[0], { abstentionPolicy: policy, lexicalIndex: true })).candidates, []);
    // A clear match survives.
    const hit = await run(queries.hit[0], { abstentionPolicy: policy });
    assert.deepEqual(hit.candidates.map(c => c.id), ['cairn.route']);
    // exact_id: a bare ID and an ID mentioned in the question bypass the gate.
    assert.deepEqual((await run('cairn.hut', { abstentionPolicy: policy })).candidates.map(c => c.id), ['cairn.hut']);
    const mentioned = await run(queries.mention[0], { abstentionPolicy: policy });
    assert.deepEqual(mentioned.candidates.map(c => c.id), ['cairn.hut']);
    assert.deepEqual(mentioned.candidates[0].retrieval.channels.slice(0, 1), ['exact_id']);
    // Embeddings down: explicit lexical fallback, never gated, still degraded.
    search.state.failAI = true;
    const fallback = await run('cairn route winter', { abstentionPolicy: policy });
    assert.equal(fallback.method, 'lexical'); assert.equal(fallback.degraded, true);
    assert.deepEqual(fallback.candidates.map(c => c.id), ['cairn.route']);
    assert.ok(!('abstention' in fallback));
    search.state.failAI = false;
    // Invalid policies are refused.
    await assert.rejects(run(queries.hit[0], { abstentionPolicy: { minMargin: -1 } }), { code: 'INVALID_ARGUMENTS' });
  } finally { env.db.close(); }
});

test('M07: dependency expansion uses one fresh canonical snapshot, never text of one version with links of another', async () => {
  await store({ request_id: 'm1', fact_id: 'snap.base', content: 'Snapshot base text.' });
  await store({ request_id: 'm2', fact_id: 'snap.top', content: 'Snapshot rule needs the base.', links: [{ type: 'depends_on', target_id: 'snap.base' }] });
  const ctx = { db, principal: owner, defaultSearchMode: 'lexical' };
  const first = await buildMemoryContext(ctx, { collection: 'shared', topic: 'snapshot rule' });
  assert.deepEqual(ids(first.text), ['snap.base', 'snap.top']);
  await store({ request_id: 'm3', fact_id: 'snap.top', expected_version: 1, content: 'Snapshot rule rewritten, no dependency now.' });
  const fresh = await buildMemoryContext(ctx, { collection: 'shared', topic: 'snapshot rule' });
  assert.ok(fresh.text.includes('rewritten'));
  assert.ok(!fresh.text.includes('needs the base'));
  assert.ok(!ids(fresh.text).includes('snap.base') || !fresh.text.includes('Required dependencies'));
});

test('MCP tools never expose include_deleted: only the owner-side API can read history before a logical delete', async () => {
  const out = await client.call('get_fact', { collection: 'shared', id: 'x', valid_at: '2025-01-05', include_deleted: true });
  assert.equal(out.error, 'INVALID_ARGUMENTS');
  assert.ok(!('include_deleted' in TOOLS.find(t => t.name === 'get_fact').inputSchema.properties));
});

/** Layered memory overlay resolution over local SQLite. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalDb } from '../../local/db.mjs';
import { MemoryError, proposeFact, approveProposal, commitProposal } from '../../src/memory/ledger.mjs';
import { MAX_LAYERS, resolveLayeredFacts, resolveLayeredFact } from '../../src/memory/layers.mjs';

const error = code => e => e instanceof MemoryError && e.code === code;

const WRITER = {
	owner_id: 'owner-demo', subject: 'client-writer',
	grants: {
		personal: ['memory:read', 'memory:write'],
		team: ['memory:read', 'memory:write'],
		branch: ['memory:read', 'memory:write']
	}
};
const REVIEWER = {
	owner_id: 'owner-demo', subject: 'owner-review',
	grants: {
		personal: ['memory:approve'],
		team: ['memory:approve'],
		branch: ['memory:approve']
	}
};
const READER = {
	owner_id: 'owner-demo', subject: 'client-reader',
	grants: {
		personal: ['memory:read'],
		team: ['memory:read'],
		branch: ['memory:read']
	}
};

let db;
let seq = 0;
beforeEach(async () => { db = await new LocalDb(':memory:').init(); seq = 0; });
afterEach(() => db.close());

async function putFact({ collection, fact_id, content, valid_from = '2020-01-01T00:00:00Z', expires_at, version = 0 }) {
	seq++;
	const request_id = `req-${String(seq).padStart(3, '0')}`;
	const command = {
		collection, request_id, fact_id, operation: 'put', expected_version: version,
		content, source: 'fictional-source', observed_at: '2020-01-01T00:00:00Z', valid_from
	};
	if (expires_at !== undefined) command.expires_at = expires_at;
	const proposal = await proposeFact(db, WRITER, command);
	await approveProposal(db, REVIEWER, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
	await commitProposal(db, WRITER, { collection, proposal_id: proposal.proposal_id }, 'put');
}

async function deleteFact({ collection, fact_id, version = 1 }) {
	seq++;
	const request_id = `req-${String(seq).padStart(3, '0')}`;
	const proposal = await proposeFact(db, WRITER, { collection, request_id, fact_id, operation: 'delete', expected_version: version });
	await approveProposal(db, REVIEWER, { collection, proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
	await commitProposal(db, WRITER, { collection, proposal_id: proposal.proposal_id }, 'delete');
}

test('MAX_LAYERS is 8', () => {
	assert.equal(MAX_LAYERS, 8);
});

test('precedence personal < team < branch with explicit provenance for overrides', async () => {
	await putFact({ collection: 'personal', fact_id: 'a-personal', content: 'fictional-only-personal' });
	await putFact({ collection: 'team', fact_id: 'b-team', content: 'fictional-only-team' });
	await putFact({ collection: 'branch', fact_id: 'c-branch', content: 'fictional-only-branch' });
	await putFact({ collection: 'personal', fact_id: 'shared-policy', content: 'fictional-policy-personal' });
	await putFact({ collection: 'team', fact_id: 'shared-policy', content: 'fictional-policy-team' });
	await putFact({ collection: 'branch', fact_id: 'shared-policy', content: 'fictional-policy-branch' });

	const result = await resolveLayeredFacts(db, READER, { layers: ['personal', 'team', 'branch'] });
	assert.deepEqual(result.layers, ['personal', 'team', 'branch']);
	assert.equal(result.total_facts, 4);
	assert.equal(result.override_count, 1);
	assert.equal(result.has_more, false);
	assert.deepEqual(result.facts.map(f => f.id), ['a-personal', 'b-team', 'c-branch', 'shared-policy']);

	const winner = result.facts.find(f => f.id === 'shared-policy');
	assert.equal(winner.layer, 'branch');
	assert.equal(winner.collection, 'branch');
	assert.equal(winner.content, 'fictional-policy-branch');
	assert.deepEqual(winner.overrides, [
		{ layer: 'personal', version: 1 },
		{ layer: 'team', version: 1 }
	]);
	const untouched = result.facts.find(f => f.id === 'a-personal');
	assert.equal(untouched.layer, 'personal');
	assert.equal(Object.hasOwn(untouched, 'overrides'), false);

	const single = await resolveLayeredFact(db, READER, { layers: ['personal', 'team', 'branch'], id: 'shared-policy' });
	assert.equal(single.layer, 'branch');
	assert.equal(single.content, 'fictional-policy-branch');
	assert.deepEqual(single.overrides, [
		{ layer: 'personal', version: 1 },
		{ layer: 'team', version: 1 }
	]);
});

test('a higher-layer override records versions from each lower layer', async () => {
	await putFact({ collection: 'personal', fact_id: 'note', content: 'fictional-personal-v1' });
	await putFact({ collection: 'personal', fact_id: 'note', content: 'fictional-personal-v2', version: 1 });
	await putFact({ collection: 'team', fact_id: 'note', content: 'fictional-team-v1' });
	const result = await resolveLayeredFacts(db, READER, { layers: ['personal', 'team'] });
	assert.equal(result.override_count, 1);
	const fact = result.facts[0];
	assert.equal(fact.layer, 'team');
	assert.equal(fact.content, 'fictional-team-v1');
	assert.deepEqual(fact.overrides, [{ layer: 'personal', version: 2 }]);
});

test('expired or deleted facts in a higher layer do not shadow a current lower layer', async () => {
	await putFact({ collection: 'personal', fact_id: 'keep', content: 'fictional-personal-live' });
	await putFact({
		collection: 'team', fact_id: 'keep', content: 'fictional-team-expired',
		valid_from: '2020-01-01T00:00:00Z', expires_at: '2021-01-01T00:00:00Z'
	});
	await putFact({ collection: 'branch', fact_id: 'keep', content: 'fictional-branch-deleted' });
	await deleteFact({ collection: 'branch', fact_id: 'keep', version: 1 });

	const result = await resolveLayeredFacts(db, READER, { layers: ['personal', 'team', 'branch'] });
	assert.equal(result.total_facts, 1);
	assert.equal(result.override_count, 0);
	const fact = result.facts[0];
	assert.equal(fact.id, 'keep');
	assert.equal(fact.layer, 'personal');
	assert.equal(fact.content, 'fictional-personal-live');
	assert.equal(Object.hasOwn(fact, 'overrides'), false);

	const single = await resolveLayeredFact(db, READER, { layers: ['personal', 'team', 'branch'], id: 'keep' });
	assert.equal(single.layer, 'personal');
	assert.equal(single.content, 'fictional-personal-live');
	assert.equal(Object.hasOwn(single, 'overrides'), false);
});

test('fail-closed FORBIDDEN when any requested layer lacks a read grant', async () => {
	await putFact({ collection: 'personal', fact_id: 'visible', content: 'fictional-visible' });
	const partial = {
		owner_id: 'owner-demo', subject: 'client-partial',
		grants: { personal: ['memory:read'], team: ['memory:read'] }
	};
	await assert.rejects(resolveLayeredFacts(db, partial, { layers: ['personal', 'team', 'branch'] }), error('FORBIDDEN'));
	await assert.rejects(resolveLayeredFact(db, partial, { layers: ['personal', 'team', 'branch'], id: 'visible' }), error('FORBIDDEN'));
	const writeOnly = {
		owner_id: 'owner-demo', subject: 'client-write-only',
		grants: { personal: ['memory:read'], team: ['memory:read'], branch: ['memory:write'] }
	};
	await assert.rejects(resolveLayeredFacts(db, writeOnly, { layers: ['personal', 'team', 'branch'] }), error('FORBIDDEN'));
	await assert.rejects(resolveLayeredFacts(db, { owner_id: 'owner-demo', subject: 'client-none' }, { layers: ['personal'] }), error('FORBIDDEN'));
});

test('layer and argument validation rejects duplicates, empty stacks, more than MAX_LAYERS and bad limits', async () => {
	for (const layers of [[], ['personal', 'personal'], ['personal', 2], 'personal', ['bad id!'], Array.from({ length: MAX_LAYERS + 1 }, (_, i) => `layer-${i}`)]) {
		await assert.rejects(resolveLayeredFacts(db, READER, { layers }), error('INVALID_ARGUMENTS'), JSON.stringify(layers));
	}
	await assert.rejects(resolveLayeredFacts(db, READER, {}), error('INVALID_ARGUMENTS'));
	await assert.rejects(resolveLayeredFacts(db, READER, { layers: ['personal'], extra: 1 }), error('INVALID_ARGUMENTS'));
	for (const limit of [0, 51, -1, 2.5, '10']) {
		await assert.rejects(resolveLayeredFacts(db, READER, { layers: ['personal'], limit }), error('INVALID_LIMIT'), String(limit));
	}
	await assert.rejects(resolveLayeredFact(db, READER, { layers: [], id: 'x' }), error('INVALID_ARGUMENTS'));
	await assert.rejects(resolveLayeredFact(db, READER, { layers: ['personal', 'personal'], id: 'x' }), error('INVALID_ARGUMENTS'));
	await assert.rejects(resolveLayeredFact(db, READER, { layers: ['personal'], id: 'bad id!' }), error('INVALID_IDENTIFIER'));
	await assert.rejects(resolveLayeredFact(db, READER, { layers: ['personal'], id: 'missing' }), error('NOT_FOUND'));
	const eight = Array.from({ length: MAX_LAYERS }, (_, i) => `layer-${i}`);
	const ok = await resolveLayeredFacts(db, { owner_id: 'owner-demo', subject: 'client-eight', grants: Object.fromEntries(eight.map(l => [l, ['memory:read']])) }, { layers: eight });
	assert.equal(ok.total_facts, 0);
});

test('ordering by id and pagination with limit and has_more', async () => {
	for (let i = 1; i <= 5; i++) {
		await putFact({ collection: 'personal', fact_id: `f-${String(i).padStart(2, '0')}`, content: `fictional-fact-${i}` });
	}
	const first = await resolveLayeredFacts(db, READER, { layers: ['personal'], limit: 2 });
	assert.deepEqual(first.facts.map(f => f.id), ['f-01', 'f-02']);
	assert.equal(first.total_facts, 5);
	assert.equal(first.has_more, true);

	const one = await resolveLayeredFacts(db, READER, { layers: ['personal'], limit: 1 });
	assert.deepEqual(one.facts.map(f => f.id), ['f-01']);
	assert.equal(one.has_more, true);

	const all = await resolveLayeredFacts(db, READER, { layers: ['personal'], limit: 5 });
	assert.deepEqual(all.facts.map(f => f.id), ['f-01', 'f-02', 'f-03', 'f-04', 'f-05']);
	assert.equal(all.has_more, false);

	const defaulted = await resolveLayeredFacts(db, READER, { layers: ['personal'] });
	assert.equal(defaulted.facts.length, 5);
	assert.equal(defaulted.has_more, false);
});

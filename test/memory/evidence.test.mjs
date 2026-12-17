/** Evidence-bound memory: links, witnesses, drift evaluation and dependency closure. Pure unit tests, fictional data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryError } from '../../src/memory/ledger.mjs';
import {
 LINK_TYPES, WITNESS_KINDS, MAX_LINKS, MAX_WITNESSES,
 normalizeLinks, normalizeWitnesses, evaluateFactDependencies, resolveDependencyClosure
} from '../../src/memory/evidence.mjs';

const error = code => e => e instanceof MemoryError && e.code === code;
const NOW = Date.UTC(2026, 5, 1);
const VALID = { valid_from: '2020-01-01T00:00:00Z', expires_at: null };

const row = (id, payload, extra = {}) => ({ id, collection_id: 'shared', version: 1, deleted: 0, payload_json: JSON.stringify({ content: `fictional-${id}`, ...VALID, ...payload }), ...extra });

test('constants expose the documented link types, witness kinds and limits', () => {
 assert.deepEqual(LINK_TYPES, ['depends_on', 'supersedes', 'contradicts', 'scoped_to']);
 assert.deepEqual(WITNESS_KINDS, ['fact_version', 'file_exists', 'file_sha256', 'json_path', 'text_contains']);
 assert.equal(MAX_LINKS, 16);
 assert.equal(MAX_WITNESSES, 8);
});

test('normalizeLinks: undefined stays undefined, valid links are sorted deterministically', () => {
 assert.equal(normalizeLinks(undefined), undefined);
 assert.deepEqual(normalizeLinks([]), []);
 const links = [
  { target_id: 'z-fact', type: 'depends_on' },
  { target_id: 'b-fact', type: 'depends_on' },
  { target_id: 'a-fact', type: 'contradicts' },
  { target_id: 'a-fact', type: 'depends_on' }
 ];
 assert.deepEqual(normalizeLinks(links), [
  { target_id: 'a-fact', type: 'contradicts' },
  { target_id: 'a-fact', type: 'depends_on' },
  { target_id: 'b-fact', type: 'depends_on' },
  { target_id: 'z-fact', type: 'depends_on' }
 ]);
 // Same pair in reverse input order yields the same normalized output.
 assert.deepEqual(normalizeLinks([...links].reverse()), normalizeLinks(links));
 // Same target with different types is allowed.
 assert.equal(normalizeLinks([{ target_id: 'a', type: 'depends_on' }, { target_id: 'a', type: 'scoped_to' }]).length, 2);
});

test('normalizeLinks rejects duplicates, invalid types and malformed arguments', () => {
 assert.throws(() => normalizeLinks([{ target_id: 'a', type: 'depends_on' }, { target_id: 'a', type: 'depends_on' }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([{ target_id: 'a', type: 'unknown' }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([{ target_id: 'bad id!', type: 'depends_on' }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([{ target_id: 'a', type: 'depends_on', extra: 1 }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([{ target_id: 'a' }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([{ type: 'depends_on' }]), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks('not-an-array'), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks(null), error('INVALID_LINKS'));
 assert.throws(() => normalizeLinks([null]), error('INVALID_LINKS'));
 const tooMany = Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({ target_id: `f-${i}`, type: 'depends_on' }));
 assert.throws(() => normalizeLinks(tooMany), error('INVALID_LINKS'));
 assert.equal(normalizeLinks(tooMany.slice(0, MAX_LINKS)).length, MAX_LINKS);
});

test('normalizeWitnesses: undefined stays undefined and all five kinds normalize', () => {
 assert.equal(normalizeWitnesses(undefined), undefined);
 assert.deepEqual(normalizeWitnesses([]), []);
 const sha = 'a'.repeat(64);
 assert.deepEqual(normalizeWitnesses([
  { kind: 'fact_version', fact_id: 'fact-a', version: 2 },
  { kind: 'fact_version', fact_id: 'fact-b', version: 1, collection: 'other' },
  { kind: 'file_exists', path: './docs/guide.md' },
  { kind: 'file_sha256', path: 'config/app.json', sha256: sha },
  { kind: 'json_path', path: 'config/app.json', pointer: '/a/0/b~1c', expected: 'yes' },
  { kind: 'json_path', path: 'config/app.json', pointer: '/flag', expected: true },
  { kind: 'json_path', path: 'config/app.json', pointer: '/n', expected: 42 },
  { kind: 'json_path', path: 'config/app.json', pointer: '/nothing', expected: null }
 ]), [
  { kind: 'fact_version', fact_id: 'fact-a', version: 2 },
  { kind: 'fact_version', fact_id: 'fact-b', version: 1, collection: 'other' },
  { kind: 'file_exists', path: 'docs/guide.md' },
  { kind: 'file_sha256', path: 'config/app.json', sha256: sha },
  { kind: 'json_path', path: 'config/app.json', pointer: '/a/0/b~1c', expected: 'yes' },
  { kind: 'json_path', path: 'config/app.json', pointer: '/flag', expected: true },
  { kind: 'json_path', path: 'config/app.json', pointer: '/n', expected: 42 },
  { kind: 'json_path', path: 'config/app.json', pointer: '/nothing', expected: null }
 ]);
 assert.deepEqual(normalizeWitnesses([{ kind: 'text_contains', path: 'src/app.mjs', needle: 'export function' }]),
  [{ kind: 'text_contains', path: 'src/app.mjs', needle: 'export function' }]);
 assert.equal(normalizeWitnesses([{ kind: 'file_exists', path: '././nested/x.txt' }])[0].path, 'nested/x.txt');
});

test('normalizeWitnesses rejects path traversal, malformed hashes, pointers and arguments', () => {
 for (const path of ['', '../secret', '/etc/passwd', 'a\\b', 'a//b', 'a/./b', './', '.', '..', 'a/..', 'a/../../b', 'bad\0path', 'a'.repeat(257)]) {
  assert.throws(() => normalizeWitnesses([{ kind: 'file_exists', path }]), error('INVALID_WITNESSES'), `path ${JSON.stringify(path)}`);
 }
 for (const sha256 of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', 42]) {
  assert.throws(() => normalizeWitnesses([{ kind: 'file_sha256', path: 'a.txt', sha256 }]), error('INVALID_WITNESSES'), String(sha256));
 }
 for (const pointer of ['', 'no-slash', 'a/b', '/a~2b', '/a~', '/bad\0pointer', `/${'a'.repeat(256)}`]) {
  assert.throws(() => normalizeWitnesses([{ kind: 'json_path', path: 'a.json', pointer, expected: 1 }]), error('INVALID_WITNESSES'), `pointer ${JSON.stringify(pointer)}`);
 }
 for (const expected of [{}, [], undefined]) {
  assert.throws(() => normalizeWitnesses([{ kind: 'json_path', path: 'a.json', pointer: '/x', expected }]), error('INVALID_WITNESSES'), String(expected));
 }
 assert.throws(() => normalizeWitnesses([{ kind: 'json_path', path: 'a.json', pointer: '/x', expected: Number.NaN }]), error('INVALID_WITNESSES'));
 for (const needle of ['', 'a\0b', 'a'.repeat(257), 42]) {
  assert.throws(() => normalizeWitnesses([{ kind: 'text_contains', path: 'a.txt', needle }]), error('INVALID_WITNESSES'), String(needle));
 }
 assert.throws(() => normalizeWitnesses([{ kind: 'fact_version', fact_id: 'fact-a', version: 0 }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([{ kind: 'fact_version', fact_id: 'fact-a', version: 1.5 }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([{ kind: 'fact_version', fact_id: 'bad id!', version: 1 }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([{ kind: 'fact_version', fact_id: 'fact-a', version: 1, collection: 'bad id!' }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([{ kind: 'fact_version', fact_id: 'fact-a', version: 1, extra: true }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([{ kind: 'unknown' }]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses([null]), error('INVALID_WITNESSES'));
 assert.throws(() => normalizeWitnesses({ kind: 'file_exists', path: 'a.txt' }), error('INVALID_WITNESSES'));
 const tooMany = Array.from({ length: MAX_WITNESSES + 1 }, () => ({ kind: 'file_exists', path: 'a.txt' }));
 assert.throws(() => normalizeWitnesses(tooMany), error('INVALID_WITNESSES'));
 assert.equal(normalizeWitnesses(tooMany.slice(0, MAX_WITNESSES)).length, MAX_WITNESSES);
});

test('evaluateFactDependencies: fact_version witness matching, advanced, deleted and missing', () => {
 const rows = [
  row('owner-ok', { witnesses: [{ kind: 'fact_version', fact_id: 'target', version: 2 }] }),
  row('owner-advanced', { witnesses: [{ kind: 'fact_version', fact_id: 'target', version: 1 }] }),
  row('owner-deleted', { witnesses: [{ kind: 'fact_version', fact_id: 'gone', version: 1 }] }),
  row('owner-missing', { witnesses: [{ kind: 'fact_version', fact_id: 'absent', version: 1 }] }),
  row('target', {}, { version: 2 }),
  row('gone', {}, { version: 1, deleted: 1 })
 ];
 const report = evaluateFactDependencies('shared', rows, null, { now: NOW });
 assert.deepEqual(report.drifted_fact_ids, ['owner-advanced', 'owner-deleted', 'owner-missing']);
 assert.deepEqual(report.dependency_drift, [
  { fact_id: 'owner-advanced', kind: 'fact_version', collection: 'shared', target_id: 'target', expected_version: 1, actual_version: 2, reason: 'version_changed' },
  { fact_id: 'owner-deleted', kind: 'fact_version', collection: 'shared', target_id: 'gone', expected_version: 1, actual_version: 1, reason: 'deleted' },
  { fact_id: 'owner-missing', kind: 'fact_version', collection: 'shared', target_id: 'absent', expected_version: 1, actual_version: null, reason: 'missing' }
 ]);
 assert.deepEqual(report.summary, { dependency_drift: 3, superseded_active: 0, explicit_contradictions: 0, drifted_facts: 3 });
 assert.equal(report.superseded_active.length, 0);
 assert.equal(report.explicit_contradictions.length, 0);
});

test('evaluateFactDependencies: fact_version witness can target another collection via allHeadsByCollection', () => {
 const rows = [
  row('checker', { witnesses: [{ kind: 'fact_version', fact_id: 'policy', version: 3, collection: 'other' }] }),
  row('other-checker', { witnesses: [{ kind: 'fact_version', fact_id: 'policy', version: 2, collection: 'other' }] })
 ];
 const otherHeads = new Map([['other', [
  { id: 'policy', version: 3, deleted: 0, payload_json: JSON.stringify({ valid_from: '2020-01-01T00:00:00Z', expires_at: null }) }
 ]]]);
 const report = evaluateFactDependencies('shared', rows, otherHeads, { now: NOW });
 assert.equal(report.dependency_drift.length, 1);
 assert.deepEqual(report.dependency_drift[0], {
  fact_id: 'other-checker', kind: 'fact_version', collection: 'other', target_id: 'policy',
  expected_version: 2, actual_version: 3, reason: 'version_changed'
 });
});

test('evaluateFactDependencies: depends_on drift for missing, deleted, expired and not-yet-valid targets', () => {
 const rows = [
  row('dependent-ok', { links: [{ target_id: 'target-ok', type: 'depends_on' }] }),
  row('dependent-missing', { links: [{ target_id: 'nowhere', type: 'depends_on' }] }),
  row('dependent-deleted', { links: [{ target_id: 'target-deleted', type: 'depends_on' }] }),
  row('dependent-expired', { links: [{ target_id: 'target-expired', type: 'depends_on' }] }),
  row('dependent-future', { links: [{ target_id: 'target-future', type: 'depends_on' }] }),
  row('target-ok', {}),
  row('target-deleted', {}, { deleted: 1 }),
  row('target-expired', { expires_at: '2025-01-01T00:00:00Z' }),
  row('target-future', { valid_from: '2030-01-01T00:00:00Z' })
 ];
 const report = evaluateFactDependencies('shared', rows, null, { now: NOW });
 assert.deepEqual(report.drifted_fact_ids, ['dependent-deleted', 'dependent-expired', 'dependent-future', 'dependent-missing']);
 assert.deepEqual(report.dependency_drift, [
  { fact_id: 'dependent-deleted', kind: 'depends_on', target_id: 'target-deleted', reason: 'deleted' },
  { fact_id: 'dependent-expired', kind: 'depends_on', target_id: 'target-expired', reason: 'expired' },
  { fact_id: 'dependent-future', kind: 'depends_on', target_id: 'target-future', reason: 'not_yet_valid' },
  { fact_id: 'dependent-missing', kind: 'depends_on', target_id: 'nowhere', reason: 'missing' }
 ]);
 assert.equal(report.summary.dependency_drift, 4);
 assert.equal(report.summary.drifted_facts, 4);
});

test('evaluateFactDependencies: superseded_active and explicit_contradictions only when both facts are live and valid', () => {
 const rows = [
  row('new-fact', { links: [{ target_id: 'old-fact', type: 'supersedes' }] }),
  row('old-fact', {}),
  row('new-expired-target', { links: [{ target_id: 'expired-fact', type: 'supersedes' }] }),
  row('expired-fact', { expires_at: '2025-01-01T00:00:00Z' }),
  row('claim-a', { links: [{ target_id: 'claim-b', type: 'contradicts' }] }),
  row('claim-b', {}),
  row('claim-c', { links: [{ target_id: 'claim-d', type: 'contradicts' }] }),
  row('claim-d', {}, { deleted: 1 }),
  row('scoped-a', { links: [{ target_id: 'scoped-b', type: 'scoped_to' }] }),
  row('scoped-b', {})
 ];
 const report = evaluateFactDependencies('shared', rows, null, { now: NOW });
 assert.deepEqual(report.superseded_active, [{ fact_id: 'new-fact', target_id: 'old-fact', target_version: 1 }]);
 assert.deepEqual(report.explicit_contradictions, [{ fact_id: 'claim-a', target_id: 'claim-b', target_version: 1 }]);
 assert.equal(report.dependency_drift.length, 0);
 assert.equal(report.summary.superseded_active, 1);
 assert.equal(report.summary.explicit_contradictions, 1);
});

test('resolveDependencyClosure: transitive depends_on chain orders dependencies before dependents', () => {
 const rowsById = new Map([
  ['A', row('A', { links: [{ target_id: 'B', type: 'depends_on' }] })],
  ['B', row('B', { links: [{ target_id: 'C', type: 'depends_on' }] })],
  ['C', row('C', {})]
 ]);
 const result = resolveDependencyClosure(['A'], rowsById);
 assert.deepEqual(result.ordered_ids, ['C', 'B', 'A']);
 assert.deepEqual(result.dependencies_added, ['B', 'C']);
 assert.deepEqual(result.missing_dependencies, []);
 assert.deepEqual(result.cycles, []);
});

test('resolveDependencyClosure: cycles terminate and are reported deterministically', () => {
 const rowsById = new Map([
  ['A', row('A', { links: [{ target_id: 'B', type: 'depends_on' }] })],
  ['B', row('B', { links: [{ target_id: 'A', type: 'depends_on' }] })],
  ['S', row('S', { links: [{ target_id: 'S', type: 'depends_on' }] })]
 ]);
 const cycle = resolveDependencyClosure(['A'], rowsById);
 assert.deepEqual(cycle.ordered_ids, ['B', 'A']);
 assert.deepEqual(cycle.dependencies_added, ['B']);
 assert.deepEqual(cycle.cycles, [['A', 'B', 'A']]);
 const self = resolveDependencyClosure(['S'], rowsById);
 assert.deepEqual(self.ordered_ids, ['S']);
 assert.deepEqual(self.cycles, [['S', 'S']]);
});

test('resolveDependencyClosure reports missing dependencies and respects maxDepth', () => {
 const rowsById = new Map([
  ['A', row('A', { links: [{ target_id: 'B', type: 'depends_on' }, { target_id: 'Z', type: 'depends_on' }] })],
  ['B', row('B', { links: [{ target_id: 'C', type: 'depends_on' }] })],
  ['C', row('C', {})]
 ]);
 const full = resolveDependencyClosure(['A'], rowsById);
 assert.deepEqual(full.ordered_ids, ['C', 'B', 'A']);
 assert.deepEqual(full.missing_dependencies, ['Z']);

 const depthOne = resolveDependencyClosure(['A'], rowsById, { maxDepth: 1 });
 assert.deepEqual(depthOne.ordered_ids, ['B', 'A']);
 assert.deepEqual(depthOne.dependencies_added, ['B']);
 assert.deepEqual(depthOne.missing_dependencies, ['Z']);

 const depthZero = resolveDependencyClosure(['A'], rowsById, { maxDepth: 0 });
 assert.deepEqual(depthZero.ordered_ids, ['A']);
 assert.deepEqual(depthZero.dependencies_added, []);
 assert.deepEqual(depthZero.missing_dependencies, []);

 assert.throws(() => resolveDependencyClosure(['A'], rowsById, { maxDepth: -1 }), error('INVALID_ARGUMENTS'));
});

test('resolveDependencyClosure handles multiple seeds and dependencies deterministically', () => {
 const rowsById = new Map([
  ['A', row('A', { links: [{ target_id: 'C', type: 'depends_on' }, { target_id: 'B', type: 'depends_on' }] })],
  ['B', row('B', {})],
  ['C', row('C', {})],
  ['D', row('D', {})]
 ]);
 const result = resolveDependencyClosure(['A', 'D'], rowsById);
 assert.deepEqual(result.ordered_ids, ['B', 'C', 'A', 'D']);
 assert.deepEqual(result.dependencies_added, ['B', 'C']);
 assert.deepEqual(result.missing_dependencies, []);
});
